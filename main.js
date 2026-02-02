(() => {
  const CAPTURE = {
    _started: false,
    _startTime: null,
    _origin: location.origin,
    _host: location.hostname,
    _rootDomain: null,
    _sessionId: null,
    _seenUrls: new Set(),
    _files: new Map(),
    _notes: [],
    _wsLogs: [],
    _wsConnections: new Map(),
    _httpLogs: [],
    _errors: [],
    _hooksInstalled: false,
    _orig: {},
    _observer: null,
    _socketIO: null,
    _saveInterval: null,

    _log(...a){console.log("%c[CAPTURE]","color:#7c3aed;font-weight:700",...a)},
    _warn(...a){console.warn("%c[CAPTURE]","color:#f59e0b;font-weight:700",...a)},
    _err(...a){console.error("%c[CAPTURE]","color:#ef4444;font-weight:700",...a)},

    _note(msg){
      this._notes.push({time:new Date().toISOString(),msg});
      this._log(msg);
    },

    _recordError(where,url,e){
      this._errors.push({
        time:new Date().toISOString(),
        where,
        url:url||null,
        error:String(e?.message||e)
      });
    },

    // ═══════════════════════════════════════════════════════════
    // CROSS-SUBDOMAIN PERSISTENCE (via window.name + cookies)
    // ═══════════════════════════════════════════════════════════
    _getRootDomain(){
      if(this._rootDomain) return this._rootDomain;
      const parts=location.hostname.split(".");
      // Handle localhost, IPs, etc.
      if(parts.length<=2) return this._rootDomain=location.hostname;
      // Get last 2 parts (e.g., "wewillwrite.com" from "join.wewillwrite.com")
      return this._rootDomain=parts.slice(-2).join(".");
    },

    _setCookie(name,value,days=7){
      const d=new Date();
      d.setTime(d.getTime()+(days*24*60*60*1000));
      const domain=this._getRootDomain();
      // Set cookie for root domain so all subdomains can read it
      document.cookie=`${name}=${encodeURIComponent(value)};expires=${d.toUTCString()};path=/;domain=.${domain};SameSite=Lax`;
    },

    _getCookie(name){
      const match=document.cookie.match(new RegExp(`(^| )${name}=([^;]+)`));
      return match?decodeURIComponent(match[2]):null;
    },

    _deleteCookie(name){
      const domain=this._getRootDomain();
      document.cookie=`${name}=;expires=Thu, 01 Jan 1970 00:00:00 GMT;path=/;domain=.${domain}`;
    },

    _save(){
      try{
        const data={
          v:3, // version
          sid:this._sessionId,
          started:this._startTime,
          wsLogs:this._wsLogs,
          httpLogs:this._httpLogs,
          notes:this._notes,
          errors:this._errors,
          seenUrls:[...this._seenUrls],
          files:[...this._files.entries()],
          connections:[...this._wsConnections.entries()].map(([k,v])=>[k,{...v,_ws:undefined}])
        };
        const json=JSON.stringify(data);
        window.name=`__CAPTURE__${json}`;
        this._setCookie("__capture_active",this._sessionId);
        this._log(`💾 Saved ${(json.length/1024).toFixed(1)}KB to window.name`);
      }catch(e){
        this._err("Save failed:",e);
      }
    },

    _restore(){
      try{
        // Check if we have data in window.name
        if(!window.name?.startsWith("__CAPTURE__")) return false;
        
        const json=window.name.slice(11); // Remove "__CAPTURE__" prefix
        const data=JSON.parse(json);
        
        if(data.v!==3) return false; // Version mismatch
        
        this._sessionId=data.sid;
        this._startTime=data.started;
        this._wsLogs=data.wsLogs||[];
        this._httpLogs=data.httpLogs||[];
        this._notes=data.notes||[];
        this._errors=data.errors||[];
        this._seenUrls=new Set(data.seenUrls||[]);
        this._files=new Map(data.files||[]);
        
        // Restore connections (without the actual WebSocket objects)
        if(data.connections){
          data.connections.forEach(([k,v])=>this._wsConnections.set(k,v));
        }
        
        this._note(`🔄 Restored session from ${data.sid?.slice(0,6)} (${this._wsLogs.length} WS msgs, ${this._httpLogs.length} HTTP reqs)`);
        return true;
      }catch(e){
        this._warn("Restore failed:",e);
        return false;
      }
    },

    _clearPersistence(){
      window.name="";
      this._deleteCookie("__capture_active");
      this._log("🗑️ Cleared persisted data");
    },

    _startAutoSave(intervalMs=5000){
      if(this._saveInterval) return;
      this._saveInterval=setInterval(()=>this._save(),intervalMs);
      // Also save before unload
      window.addEventListener("beforeunload",()=>this._save());
      this._log(`⏰ Auto-save every ${intervalMs/1000}s`);
    },

    _safeAddFile(path,obj){
      const ex=this._files.get(path);
      const size=v=>typeof v==="string"?v.length:(v?.byteLength||0);
      if(!ex||size(obj.data)>size(ex.data)) this._files.set(path,obj);
    },

    async _sha1(str){
      const d=await crypto.subtle.digest("SHA-1",new TextEncoder().encode(str));
      return [...new Uint8Array(d)].map(b=>b.toString(16).padStart(2,"0")).join("");
    },

    async _path(url){
      try{
        const u=new URL(url,location.href);
        let p=u.origin!==this._origin
          ? `_external/${u.hostname}${u.pathname}`
          : u.pathname;
        p=p.replace(/^\/+/,"")||"index";
        if(u.search){
          p+=`.q_${await this._sha1(u.search)}`;
        }
        return p;
      }catch{
        return `_unknown/${Math.random().toString(36).slice(2)}`;
      }
    },

    _isText(ct){
      return /text|json|javascript|xml|svg|manifest/i.test(ct||"");
    },

    // Parse Socket.IO packet format
    _parseSocketIO(data){
      if(typeof data!=="string") return {raw:data};
      // Socket.IO format: <packet type>[<namespace>,][<ack id>][<json data>]
      // Packet types: 0=CONNECT, 1=DISCONNECT, 2=EVENT, 3=ACK, 4=ERROR, 5=BINARY_EVENT, 6=BINARY_ACK
      const types=["CONNECT","DISCONNECT","EVENT","ACK","ERROR","BINARY_EVENT","BINARY_ACK"];
      const match=data.match(/^(\d)(.*)$/s);
      if(!match) return {raw:data};
      
      const typeNum=parseInt(match[1]);
      const rest=match[2];
      const parsed={type:types[typeNum]||typeNum,typeNum};
      
      // Try to extract event name and data for EVENT packets
      if(typeNum===2||typeNum===5){
        try{
          // Format: ["eventName", ...args]
          const jsonMatch=rest.match(/^[^[]*(\[.+\])$/s);
          if(jsonMatch){
            const arr=JSON.parse(jsonMatch[1]);
            if(Array.isArray(arr)&&arr.length>0){
              parsed.event=arr[0];
              parsed.args=arr.slice(1);
            }
          }
        }catch{}
      }
      
      // Try to parse any JSON in the packet
      try{
        const jsonStart=rest.indexOf("{");
        const jsonEnd=rest.lastIndexOf("}");
        if(jsonStart!==-1&&jsonEnd>jsonStart){
          parsed.json=JSON.parse(rest.slice(jsonStart,jsonEnd+1));
        }
      }catch{}
      
      parsed.raw=data;
      return parsed;
    },

    _snapshotHTML(name){
      try{
        this._safeAddFile(name,{
          kind:"html",
          mime:"text/html",
          data:document.documentElement.outerHTML,
          url:location.href,
          time:new Date().toISOString()
        });
      }catch(e){this._recordError("html",location.href,e)}
    },

    // ═══════════════════════════════════════════════════════════
    // CAPTURE ALL FRONTEND RESOURCES (passive, non-blocking)
    // ═══════════════════════════════════════════════════════════
    _captureAllResources(){
      try{
        // Capture all inline scripts
        document.querySelectorAll("script").forEach((s,i)=>{
          try{
            if(s.textContent&&s.textContent.trim().length>10){
              this._safeAddFile(`scripts/inline_${i}.js`,{
                kind:"inline-script",
                mime:"application/javascript",
                data:s.textContent,
                url:location.href,
                time:new Date().toISOString()
              });
            }
            if(s.src) this._seenUrls.add(s.src);
          }catch{}
        });
        
        // Capture all inline styles
        document.querySelectorAll("style").forEach((s,i)=>{
          try{
            if(s.textContent&&s.textContent.trim().length>10){
              this._safeAddFile(`styles/inline_${i}.css`,{
                kind:"inline-style",
                mime:"text/css",
                data:s.textContent,
                url:location.href,
                time:new Date().toISOString()
              });
            }
          }catch{}
        });
        
        // Capture linked stylesheets URLs (don't fetch)
        document.querySelectorAll("link[rel='stylesheet']").forEach(l=>{
          if(l.href) this._seenUrls.add(l.href);
        });
        
        // Capture all image URLs
        document.querySelectorAll("img").forEach(img=>{
          if(img.src) this._seenUrls.add(img.src);
        });
        
        // Capture meta tags
        const metas={};
        document.querySelectorAll("meta").forEach(m=>{
          const name=m.name||m.property||m.httpEquiv||"unknown";
          metas[name]=m.content;
        });
        this._safeAddFile("_meta/meta_tags.json",{
          kind:"meta",
          mime:"application/json",
          data:JSON.stringify(metas,null,2),
          url:location.href,
          time:new Date().toISOString()
        });
        
        this._note(`📦 Captured ${this._files.size} files`);
      }catch(e){
        this._recordError("captureResources",location.href,e);
      }
    },

    _captureStorage(){
      try{
        this._safeAddFile("storage/cookies.txt",{
          kind:"cookies",
          mime:"text/plain",
          data:document.cookie||"",
          url:location.href,
          time:new Date().toISOString()
        });

        const dump=s=>{
          const o={};
          for(let i=0;i<s.length;i++){
            const k=s.key(i);
            o[k]=s.getItem(k);
          }
          return o;
        };

        this._safeAddFile("storage/localStorage.json",{
          kind:"localStorage",
          mime:"application/json",
          data:JSON.stringify(dump(localStorage),null,2),
          url:location.href,
          time:new Date().toISOString()
        });

        this._safeAddFile("storage/sessionStorage.json",{
          kind:"sessionStorage",
          mime:"application/json",
          data:JSON.stringify(dump(sessionStorage),null,2),
          url:location.href,
          time:new Date().toISOString()
        });

        this._note("Storage captured");
      }catch(e){this._recordError("storage",location.href,e)}
    },

    async _dumpIndexedDB(){
      if(!indexedDB.databases) return;
      try{
        const dbs=await indexedDB.databases();
        for(const d of dbs){
          const name=d.name;
          const req=indexedDB.open(name);
          req.onsuccess=()=>{
            const db=req.result;
            const out={};
            db.objectStoreNames.forEach(store=>{
              out[store]=[];
              const tx=db.transaction(store,"readonly");
              const os=tx.objectStore(store);
              os.openCursor().onsuccess=e=>{
                const c=e.target.result;
                if(c){out[store].push(c.value);c.continue();}
              };
            });
            setTimeout(()=>{
              this._safeAddFile(`storage/indexeddb/${name}.json`,{
                kind:"indexeddb",
                mime:"application/json",
                data:JSON.stringify(out,null,2),
                url:location.href,
                time:new Date().toISOString()
              });
            },500);
          };
        }
      }catch(e){this._recordError("indexeddb",null,e)}
    },

    _installHooks(){
      if(this._hooksInstalled) return;
      this._hooksInstalled=true;

      // ═══════════════════════════════════════════════════════════
      // FETCH - PASSIVE observation only (never blocks or modifies)
      // ═══════════════════════════════════════════════════════════
      this._orig.fetch=window.fetch;
      const captureRef=this;
      window.fetch=function(...args){
        // Call original IMMEDIATELY - don't await, don't modify
        const promise=captureRef._orig.fetch.apply(this,args);
        
        // Log in background after the fact
        promise.then(res=>{
          try{
            let url="";
            if(typeof args[0]==="string") url=args[0];
            else if(args[0]?.url) url=args[0].url;
            
            // Skip analytics
            if(!/sentry|analytics|telemetry|google|facebook|doubleclick/i.test(url)){
              captureRef._httpLogs.push({
                time:new Date().toISOString(),
                type:"fetch",
                url,
                method:args[1]?.method||"GET",
                status:res?.status
              });
            }
          }catch{}
        }).catch(()=>{});
        
        // Return original promise unchanged
        return promise;
      };

      // ═══════════════════════════════════════════════════════════
      // XHR - PASSIVE observation only
      // ═══════════════════════════════════════════════════════════
      this._orig.xhrOpen=XMLHttpRequest.prototype.open;
      this._orig.xhrSend=XMLHttpRequest.prototype.send;

      const xhrOpenOrig=this._orig.xhrOpen;
      XMLHttpRequest.prototype.open=function(method,url,...rest){
        try{this.__captureUrl=url;this.__captureMethod=method;}catch{}
        return xhrOpenOrig.apply(this,[method,url,...rest]);
      };

      const xhrSendOrig=this._orig.xhrSend;
      XMLHttpRequest.prototype.send=function(body){
        const xhr=this;
        try{
          xhr.addEventListener("load",function(){
            try{
              const url=xhr.__captureUrl||"";
              if(!/sentry|analytics|telemetry|google|facebook|doubleclick/i.test(url)){
                CAPTURE._httpLogs.push({
                  time:new Date().toISOString(),
                  type:"xhr",
                  url,
                  method:xhr.__captureMethod,
                  status:xhr.status
                });
              }
            }catch{}
          });
        }catch{}
        return xhrSendOrig.apply(this,[body]);
      };

      // ═══════════════════════════════════════════════════════════
      // WEBSOCKET - COMPLETE CAPTURE OF EVERYTHING
      // ═══════════════════════════════════════════════════════════
      this._orig.WebSocket=window.WebSocket;
      const self=this;
      
      // Store original prototype methods
      const OriginalWebSocket = this._orig.WebSocket;
      const origProto = OriginalWebSocket.prototype;
      
      window.WebSocket=function(url,protocols){
        const wsUrl=String(url);
        const connId=Math.random().toString(36).slice(2,10);
        const isSocketIO=/socket\.io/i.test(wsUrl);
        const createdAt=new Date().toISOString();
        
        // Parse URL for headers info
        let parsedUrl;
        try{
          parsedUrl=new URL(wsUrl,location.href);
        }catch(e){
          parsedUrl={href:wsUrl,origin:"",hostname:"",pathname:"",search:"",protocol:""};
        }
        
        // Extract query parameters (often contains auth tokens, session info)
        const queryParams={};
        if(parsedUrl.search){
          parsedUrl.search.slice(1).split("&").forEach(p=>{
            const [k,v]=p.split("=");
            if(k) queryParams[decodeURIComponent(k)]=v?decodeURIComponent(v):"";
          });
        }
        
        // Create connection info with ALL details
        const connInfo={
          connId,
          url:wsUrl,
          fullUrl:parsedUrl.href,
          origin:parsedUrl.origin,
          hostname:parsedUrl.hostname,
          pathname:parsedUrl.pathname,
          protocol:parsedUrl.protocol,
          queryString:parsedUrl.search,
          queryParams,
          protocols:protocols?[].concat(protocols):[],
          isSocketIO,
          createdAt,
          openedAt:null,
          closedAt:null,
          state:"CONNECTING",
          readyState:0,
          extensions:"",
          selectedProtocol:"",
          binaryType:"blob",
          bufferedAmount:0,
          closeCode:null,
          closeReason:"",
          messageCount:{in:0,out:0,total:0},
          bytesReceived:0,
          bytesSent:0,
          errors:[],
          handshakeHeaders:{
            // These are typically sent automatically by the browser
            "Upgrade":"websocket",
            "Connection":"Upgrade",
            "Sec-WebSocket-Version":"13",
            "Origin":location.origin,
            "Host":parsedUrl.host
          },
          messages:[]
        };
        
        self._wsConnections.set(connId,connInfo);
        self._note(`🔌 WebSocket CONNECTING: ${wsUrl}`);
        self._log("WebSocket Connection Details:",connInfo);
        
        // Create the actual WebSocket
        const ws=protocols
          ? new OriginalWebSocket(url,protocols)
          : new OriginalWebSocket(url);
        
        // Store reference to original ws in connection info
        connInfo._ws=ws;
        
        // Helper to log messages with full details
        const logMessage=(dir,data,event)=>{
          const timestamp=new Date().toISOString();
          const msgId=`${connId}-${connInfo.messageCount.total++}`;
          
          // Calculate size
          let size=0;
          let dataType="unknown";
          let dataPreview="";
          let parsedData=null;
          
          if(typeof data==="string"){
            size=data.length;
            dataType="string";
            dataPreview=data.slice(0,500);
            // Try to parse as JSON
            try{
              parsedData=JSON.parse(data);
              dataType="json";
            }catch{}
          }else if(data instanceof Blob){
            size=data.size;
            dataType="blob";
            dataPreview=`[Blob: ${data.size} bytes, type: ${data.type}]`;
          }else if(data instanceof ArrayBuffer){
            size=data.byteLength;
            dataType="arraybuffer";
            dataPreview=`[ArrayBuffer: ${data.byteLength} bytes]`;
            // Try to decode as text
            try{
              const decoded=new TextDecoder().decode(data);
              if(decoded.length<1000) dataPreview=decoded;
            }catch{}
          }else if(ArrayBuffer.isView(data)){
            size=data.byteLength;
            dataType="typedarray";
            dataPreview=`[${data.constructor.name}: ${data.byteLength} bytes]`;
          }
          
          // Update byte counts
          if(dir==="OUT") connInfo.bytesSent+=size;
          else connInfo.bytesReceived+=size;
          connInfo.messageCount[dir.toLowerCase()]++;
          
          const entry={
            msgId,
            time:timestamp,
            connId,
            url:wsUrl,
            dir,
            dataType,
            size,
            raw:data,
            preview:dataPreview,
            parsed:null
          };
          
          // Parse Socket.IO format
          if(isSocketIO&&typeof data==="string"){
            entry.parsed=self._parseSocketIO(data);
            entry.socketIO={
              packetType:entry.parsed.type,
              event:entry.parsed.event||null,
              args:entry.parsed.args||null,
              json:entry.parsed.json||null
            };
            
            if(entry.parsed.event){
              self._log(`🔥 [WS ${dir}] ${entry.parsed.type}: ${entry.parsed.event}`,entry.parsed.args);
            }else{
              self._log(`📡 [WS ${dir}] ${entry.parsed.type}`,data.slice(0,100));
            }
          }else if(parsedData){
            entry.parsed=parsedData;
            self._log(`📨 [WS ${dir}] JSON:`,parsedData);
          }else{
            self._log(`📨 [WS ${dir}]`,dataPreview);
          }
          
          // Add to connection's message history
          connInfo.messages.push({
            msgId,time:timestamp,dir,dataType,size,preview:dataPreview.slice(0,200)
          });
          
          self._wsLogs.push(entry);
          return entry;
        };
        
        // ═══ INTERCEPT SEND ═══
        const origSend=ws.send.bind(ws);
        ws.send=function(data){
          try{
            logMessage("OUT",data);
          }catch(e){
            self._recordError("ws.send.log",wsUrl,e);
          }
          return origSend(data);
        };
        
        // ═══ INTERCEPT CLOSE ═══
        const origClose=ws.close.bind(ws);
        ws.close=function(code,reason){
          self._note(`🔌 WebSocket CLOSING: ${connId} (code: ${code}, reason: ${reason})`);
          connInfo.manualClose=true;
          connInfo.closeInitiatedAt=new Date().toISOString();
          return origClose(code,reason);
        };
        
        // ═══ OPEN EVENT - Capture handshake response info ═══
        ws.addEventListener("open",(e)=>{
          connInfo.openedAt=new Date().toISOString();
          connInfo.state="OPEN";
          connInfo.readyState=ws.readyState;
          connInfo.extensions=ws.extensions||"";
          connInfo.selectedProtocol=ws.protocol||"";
          connInfo.binaryType=ws.binaryType;
          
          // Response headers from successful handshake
          connInfo.responseHeaders={
            "Upgrade":"websocket",
            "Connection":"Upgrade",
            "Sec-WebSocket-Accept":"[browser-handled]",
            "Sec-WebSocket-Extensions":ws.extensions||"none",
            "Sec-WebSocket-Protocol":ws.protocol||"none"
          };
          
          self._note(`✅ WebSocket OPENED: ${connId}`);
          self._log("WebSocket Handshake Complete:",{
            connId,
            url:wsUrl,
            protocol:ws.protocol,
            extensions:ws.extensions,
            readyState:ws.readyState,
            binaryType:ws.binaryType
          });
          
          // Log open event
          self._wsLogs.push({
            time:connInfo.openedAt,
            connId,
            url:wsUrl,
            eventType:"OPEN",
            readyState:ws.readyState,
            protocol:ws.protocol,
            extensions:ws.extensions
          });
        });
        
        // ═══ MESSAGE EVENT - Full capture ═══
        ws.addEventListener("message",(e)=>{
          try{
            logMessage("IN",e.data,e);
          }catch(err){
            self._recordError("ws.message.log",wsUrl,err);
          }
        });
        
        // ═══ CLOSE EVENT - Full details ═══
        ws.addEventListener("close",(e)=>{
          connInfo.closedAt=new Date().toISOString();
          connInfo.state="CLOSED";
          connInfo.readyState=ws.readyState;
          connInfo.closeCode=e.code;
          connInfo.closeReason=e.reason||"";
          connInfo.wasClean=e.wasClean;
          
          // Common close codes
          const closeCodes={
            1000:"Normal Closure",
            1001:"Going Away",
            1002:"Protocol Error",
            1003:"Unsupported Data",
            1005:"No Status Received",
            1006:"Abnormal Closure",
            1007:"Invalid Payload",
            1008:"Policy Violation",
            1009:"Message Too Big",
            1010:"Missing Extension",
            1011:"Internal Error",
            1012:"Service Restart",
            1013:"Try Again Later",
            1014:"Bad Gateway",
            1015:"TLS Handshake Failed"
          };
          
          connInfo.closeCodeMeaning=closeCodes[e.code]||"Unknown";
          
          self._note(`❌ WebSocket CLOSED: ${connId} (${e.code}: ${connInfo.closeCodeMeaning})`);
          self._log("WebSocket Close Details:",{
            connId,
            code:e.code,
            meaning:connInfo.closeCodeMeaning,
            reason:e.reason,
            wasClean:e.wasClean,
            duration:`${(new Date(connInfo.closedAt)-new Date(connInfo.openedAt))/1000}s`,
            messagesIn:connInfo.messageCount.in,
            messagesOut:connInfo.messageCount.out,
            bytesReceived:connInfo.bytesReceived,
            bytesSent:connInfo.bytesSent
          });
          
          // Log close event
          self._wsLogs.push({
            time:connInfo.closedAt,
            connId,
            url:wsUrl,
            eventType:"CLOSE",
            closeCode:e.code,
            closeCodeMeaning:connInfo.closeCodeMeaning,
            closeReason:e.reason,
            wasClean:e.wasClean,
            totalMessages:connInfo.messageCount.total,
            bytesReceived:connInfo.bytesReceived,
            bytesSent:connInfo.bytesSent
          });
        });
        
        // ═══ ERROR EVENT - Capture all errors ═══
        ws.addEventListener("error",(e)=>{
          const errorTime=new Date().toISOString();
          const errorInfo={
            time:errorTime,
            type:e.type,
            message:e.message||"WebSocket Error",
            target:wsUrl
          };
          
          connInfo.errors.push(errorInfo);
          connInfo.lastError=errorInfo;
          
          self._err(`WebSocket ERROR: ${connId}`,errorInfo);
          self._recordError("websocket",wsUrl,e);
          
          // Log error event
          self._wsLogs.push({
            time:errorTime,
            connId,
            url:wsUrl,
            eventType:"ERROR",
            error:errorInfo
          });
        });
        
        // ═══ TRACK PROPERTY CHANGES ═══
        const trackProperty=(prop)=>{
          let value=ws[prop];
          Object.defineProperty(ws,prop,{
            get:()=>value,
            set:(v)=>{
              self._log(`WebSocket.${prop} changed:`,{connId,from:value,to:v});
              value=v;
              connInfo[prop]=v;
            }
          });
        };
        
        // Track binaryType changes
        setTimeout(()=>{
          connInfo.binaryType=ws.binaryType;
        },0);
        
        return ws;
      };
      
      // Copy static properties and prototype
      window.WebSocket.CONNECTING=0;
      window.WebSocket.OPEN=1;
      window.WebSocket.CLOSING=2;
      window.WebSocket.CLOSED=3;
      window.WebSocket.prototype=origProto;
      
      // ═══ ALSO HOOK EventSource FOR SSE ═══
      if(window.EventSource){
        this._orig.EventSource=window.EventSource;
        window.EventSource=function(url,config){
          const es=new self._orig.EventSource(url,config);
          const esId=Math.random().toString(36).slice(2,10);
          
          self._note(`📡 EventSource connecting: ${url}`);
          
          es.addEventListener("open",()=>{
            self._note(`✅ EventSource opened: ${esId}`);
          });
          
          es.addEventListener("message",(e)=>{
            self._wsLogs.push({
              time:new Date().toISOString(),
              connId:esId,
              url,
              type:"SSE",
              dir:"IN",
              event:e.type,
              data:e.data,
              lastEventId:e.lastEventId
            });
            self._log(`[SSE IN]`,e.data);
          });
          
          es.addEventListener("error",(e)=>{
            self._recordError("eventsource",url,e);
          });
          
          return es;
        };
      }

      // ═══════════════════════════════════════════════════════════
      // HOOK EXISTING SOCKET.IO INSTANCE (if loaded before us)
      // ═══════════════════════════════════════════════════════════
      this._hookExistingSocketIO();

      // ═══════════════════════════════════════════════════════════
      // DOM OBSERVER
      // ═══════════════════════════════════════════════════════════
      this._observer=new MutationObserver(m=>{
        m.forEach(x=>x.addedNodes.forEach(n=>{
          if(n?.src) this._seenUrls.add(n.src);
          if(n?.href) this._seenUrls.add(n.href);
        }));
      });
      this._observer.observe(document,{subtree:true,childList:true});

      // Webpack/Vite hint
      Object.keys(window).some(k=>/^webpackChunk|__vite/i.test(k)) && this._note("Bundler detected");
    },

    // Try to hook into existing Socket.IO manager
    _hookExistingSocketIO(){
      const tryHook=()=>{
        try{
          // Look for socket.io instance
          if(window.io&&typeof window.io==="function"){
            this._note("Found global io()");
          }
          
          // Scan for socket instances on window (skip cross-origin frames)
          for(const key of Object.keys(window)){
            try{
              const val=window[key];
              // Skip if it's a cross-origin frame or window
              if(val===window||val?.window===val) continue;
              if(val&&typeof val==="object"&&val.emit&&val.on&&val.io){
                this._note(`Found Socket.IO instance: window.${key}`);
                this._wrapSocketIO(val,key);
              }
            }catch(e){
              // Skip cross-origin or inaccessible properties
            }
          }
        }catch(e){
          // Silently ignore cross-origin errors
        }
      };
      
      tryHook();
      setTimeout(tryHook,1000);
      setTimeout(tryHook,3000);
    },

    // Wrap a Socket.IO socket instance
    _wrapSocketIO(socket,name){
      if(socket.__captured) return;
      socket.__captured=true;
      this._socketIO=socket;
      
      const origEmit=socket.emit.bind(socket);
      socket.emit=(...args)=>{
        const entry={
          time:new Date().toISOString(),
          source:name,
          dir:"OUT",
          event:args[0],
          args:args.slice(1)
        };
        this._wsLogs.push(entry);
        this._log(`[Socket.IO OUT] ${args[0]}`,args.slice(1));
        return origEmit(...args);
      };
      
      // Hook onAny if available (Socket.IO v3+)
      if(typeof socket.onAny==="function"){
        socket.onAny((event,...args)=>{
          const entry={
            time:new Date().toISOString(),
            source:name,
            dir:"IN",
            event,
            args
          };
          this._wsLogs.push(entry);
          this._log(`[Socket.IO IN] ${event}`,args);
        });
        this._note(`Hooked Socket.IO onAny for ${name}`);
      }
      
      this._note(`Wrapped Socket.IO socket: ${name}`);
    },

    // ═══════════════════════════════════════════════════════════
    // LIVE VIEW - watch captured traffic
    // ═══════════════════════════════════════════════════════════
    watch(n=20){
      console.log("%c═══ WEBSOCKET TRAFFIC (last "+n+") ═══","color:#22c55e;font-weight:bold;font-size:14px");
      console.table(this._wsLogs.slice(-n).map(l=>({
        time:l.time?.slice(11,23),
        conn:l.connId?.slice(0,6),
        type:l.eventType||l.dir,
        event:l.parsed?.event||l.event||l.socketIO?.event||"",
        size:l.size||"",
        data:JSON.stringify(l.parsed?.args||l.args||l.preview||l.raw||"").slice(0,100)
      })));
    },
    
    // Watch specific connection
    watchConn(connId){
      const logs=this._wsLogs.filter(l=>l.connId?.startsWith(connId));
      console.log(`%c═══ CONNECTION ${connId} (${logs.length} messages) ═══`,"color:#22c55e;font-weight:bold");
      console.table(logs.map(l=>({
        time:l.time?.slice(11,23),
        type:l.eventType||l.dir,
        event:l.parsed?.event||l.event||"",
        data:JSON.stringify(l.parsed?.args||l.args||l.raw||"").slice(0,100)
      })));
    },
    
    // Show all connections with stats
    connections(){
      console.log("%c═══ WEBSOCKET CONNECTIONS ═══","color:#22c55e;font-weight:bold;font-size:14px");
      const conns=[...this._wsConnections.values()].map(c=>({
        id:c.connId,
        state:c.state,
        url:c.url?.slice(0,60),
        protocol:c.selectedProtocol||"none",
        msgsIn:c.messageCount?.in||0,
        msgsOut:c.messageCount?.out||0,
        bytesIn:c.bytesReceived||0,
        bytesOut:c.bytesSent||0,
        errors:c.errors?.length||0
      }));
      console.table(conns);
      return conns;
    },
    
    // Get full connection details
    connDetails(connId){
      for(const [id,conn] of this._wsConnections){
        if(id.startsWith(connId)){
          console.log("%c═══ CONNECTION DETAILS ═══","color:#22c55e;font-weight:bold");
          console.log(JSON.parse(JSON.stringify({
            ...conn,
            _ws:undefined,
            messages:conn.messages?.slice(-20)
          },null,2)));
          return conn;
        }
      }
      console.warn("Connection not found:",connId);
    },

    // Get events by name
    events(name){
      const matches=this._wsLogs.filter(l=>(l.parsed?.event||l.event||l.socketIO?.event)===name);
      console.log(`%c═══ EVENT: ${name} (${matches.length} matches) ═══`,"color:#22c55e;font-weight:bold");
      console.table(matches.map(l=>({
        time:l.time?.slice(11,23),
        dir:l.dir,
        args:JSON.stringify(l.parsed?.args||l.args||"").slice(0,100)
      })));
      return matches;
    },
    
    // List all unique events
    allEvents(){
      const evs={};
      this._wsLogs.forEach(l=>{
        const e=l.parsed?.event||l.event||l.socketIO?.event;
        if(e){
          if(!evs[e]) evs[e]={in:0,out:0};
          if(l.dir==="IN") evs[e].in++;
          else if(l.dir==="OUT") evs[e].out++;
        }
      });
      console.log("%c═══ ALL EVENTS ═══","color:#22c55e;font-weight:bold;font-size:14px");
      console.table(evs);
      return evs;
    },
    
    // Search messages
    search(term){
      const matches=this._wsLogs.filter(l=>{
        const str=JSON.stringify(l);
        return str.toLowerCase().includes(term.toLowerCase());
      });
      console.log(`%c═══ SEARCH: "${term}" (${matches.length} matches) ═══`,"color:#22c55e;font-weight:bold");
      console.table(matches.slice(-30).map(l=>({
        time:l.time?.slice(11,23),
        dir:l.dir||l.eventType,
        event:l.parsed?.event||l.event||"",
        data:JSON.stringify(l.parsed?.args||l.args||l.raw||"").slice(0,80)
      })));
      return matches;
    },
    
    // Get raw messages (for manual analysis)
    raw(n=50){
      return this._wsLogs.slice(-n);
    },

    // Get HTTP traffic
    http(n=20){
      console.log("%c═══ HTTP TRAFFIC (last "+n+") ═══","color:#3b82f6;font-weight:bold;font-size:14px");
      console.table(this._httpLogs.slice(-n).map(l=>({
        time:l.time?.slice(11,23),
        method:l.method,
        url:l.url?.slice(0,50),
        status:l.status,
        body:JSON.stringify(l.requestBody||"").slice(0,40)
      })));
    },
    
    // Full stats
    stats(){
      const wsIn=this._wsLogs.filter(l=>l.dir==="IN").length;
      const wsOut=this._wsLogs.filter(l=>l.dir==="OUT").length;
      const stats={
        running:this._started,
        duration:this._startTime?`${Math.round((Date.now()-new Date(this._startTime))/1000)}s`:"-",
        wsConnections:this._wsConnections.size,
        wsMessages:this._wsLogs.length,
        wsIn,wsOut,
        httpRequests:this._httpLogs.length,
        filesCaptured:this._files.size,
        errors:this._errors.length
      };
      console.log("%c═══ CAPTURE STATS ═══","color:#22c55e;font-weight:bold;font-size:14px");
      console.table([stats]);
      return stats;
    },

    run(){
      if(this._started) return this._warn("Already running");
      
      // Try to restore previous session from another subdomain
      const restored=this._restore();
      const existingSession=this._getCookie("__capture_active");
      
      if(restored&&existingSession){
        this._note(`📍 Continuing session on ${location.hostname}`);
        this._started=true;
      }else{
        // Fresh start
        this._sessionId=Math.random().toString(36).slice(2,10)+Date.now().toString(36);
        this._startTime=new Date().toISOString();
        this._started=true;
        this._note(`🚀 CAPTURE started (session: ${this._sessionId.slice(0,8)})`);
      }

      this._installHooks();
      this._startAutoSave(3000); // Save every 3 seconds
      
      // Capture in background - don't block page!
      setTimeout(()=>{
        try{
          this._snapshotHTML("index.html");
          this._captureStorage();
          this._captureAllResources();
        }catch{}
      },100);

      this._note(`✅ Hooks installed on ${location.hostname} - page should work normally`);
    },

    // Stop and clear all persisted data
    stop(){
      this._started=false;
      if(this._saveInterval){
        clearInterval(this._saveInterval);
        this._saveInterval=null;
      }
      this._clearPersistence();
      this._note("🛑 CAPTURE stopped and data cleared");
    },

    // ═══════════════════════════════════════════════════════════
    // EMBEDDED MINIMAL ZIP IMPLEMENTATION (no external deps)
    // ═══════════════════════════════════════════════════════════
    _miniZip:{
      _crc32Table:null,
      _getCrc32Table(){
        if(this._crc32Table) return this._crc32Table;
        const t=[];
        for(let n=0;n<256;n++){
          let c=n;
          for(let k=0;k<8;k++) c=c&1?0xEDB88320^(c>>>1):c>>>1;
          t[n]=c;
        }
        return this._crc32Table=t;
      },
      crc32(data){
        const t=this._getCrc32Table();
        const bytes=typeof data==="string"?new TextEncoder().encode(data):new Uint8Array(data);
        let crc=0xFFFFFFFF;
        for(let i=0;i<bytes.length;i++) crc=(crc>>>8)^t[(crc^bytes[i])&0xFF];
        return (crc^0xFFFFFFFF)>>>0;
      },
      _dosTime(date){
        const d=date||new Date();
        const time=((d.getHours()&0x1F)<<11)|((d.getMinutes()&0x3F)<<5)|((d.getSeconds()>>1)&0x1F);
        const day=((d.getFullYear()-1980)<<9)|((d.getMonth()+1)<<5)|(d.getDate()&0x1F);
        return {time,date:day};
      },
      async create(files){
        // files = [{name:"path/file.txt", data:"content" or Uint8Array}]
        const entries=[];
        let offset=0;
        const enc=new TextEncoder();
        
        // Build file entries
        for(const f of files){
          const nameBytes=enc.encode(f.name);
          const dataBytes=typeof f.data==="string"?enc.encode(f.data):new Uint8Array(f.data||[]);
          const crc=this.crc32(dataBytes);
          const {time,date}=this._dosTime();
          
          // Try to compress with DeflateRaw if available
          let compressed=dataBytes;
          let method=0; // 0=store, 8=deflate
          
          if(window.CompressionStream&&dataBytes.length>100){
            try{
              const cs=new CompressionStream("deflate-raw");
              const writer=cs.writable.getWriter();
              writer.write(dataBytes);
              writer.close();
              const chunks=[];
              const reader=cs.readable.getReader();
              while(true){
                const {done,value}=await reader.read();
                if(done) break;
                chunks.push(value);
              }
              const totalLen=chunks.reduce((a,c)=>a+c.length,0);
              compressed=new Uint8Array(totalLen);
              let pos=0;
              for(const c of chunks){compressed.set(c,pos);pos+=c.length;}
              if(compressed.length<dataBytes.length) method=8;
              else compressed=dataBytes;
            }catch{compressed=dataBytes;}
          }
          
          // Local file header (30 bytes + name + data)
          const header=new Uint8Array(30+nameBytes.length);
          const hv=new DataView(header.buffer);
          hv.setUint32(0,0x04034b50,true); // signature
          hv.setUint16(4,20,true); // version needed
          hv.setUint16(6,0,true); // flags
          hv.setUint16(8,method,true); // compression
          hv.setUint16(10,time,true);
          hv.setUint16(12,date,true);
          hv.setUint32(14,crc,true);
          hv.setUint32(18,compressed.length,true); // compressed size
          hv.setUint32(22,dataBytes.length,true); // uncompressed size
          hv.setUint16(26,nameBytes.length,true);
          hv.setUint16(28,0,true); // extra field length
          header.set(nameBytes,30);
          
          entries.push({
            name:nameBytes,
            header,
            data:compressed,
            crc,
            compSize:compressed.length,
            uncompSize:dataBytes.length,
            offset,
            method,
            time,date
          });
          offset+=header.length+compressed.length;
        }
        
        // Build central directory
        const cdEntries=[];
        for(const e of entries){
          const cd=new Uint8Array(46+e.name.length);
          const cv=new DataView(cd.buffer);
          cv.setUint32(0,0x02014b50,true); // signature
          cv.setUint16(4,20,true); // version made by
          cv.setUint16(6,20,true); // version needed
          cv.setUint16(8,0,true); // flags
          cv.setUint16(10,e.method,true);
          cv.setUint16(12,e.time,true);
          cv.setUint16(14,e.date,true);
          cv.setUint32(16,e.crc,true);
          cv.setUint32(20,e.compSize,true);
          cv.setUint32(24,e.uncompSize,true);
          cv.setUint16(28,e.name.length,true);
          cv.setUint16(30,0,true); // extra
          cv.setUint16(32,0,true); // comment
          cv.setUint16(34,0,true); // disk
          cv.setUint16(36,0,true); // internal attr
          cv.setUint32(38,0,true); // external attr
          cv.setUint32(42,e.offset,true);
          cd.set(e.name,46);
          cdEntries.push(cd);
        }
        
        const cdSize=cdEntries.reduce((a,c)=>a+c.length,0);
        const cdOffset=offset;
        
        // End of central directory (22 bytes)
        const eocd=new Uint8Array(22);
        const ev=new DataView(eocd.buffer);
        ev.setUint32(0,0x06054b50,true);
        ev.setUint16(4,0,true); // disk
        ev.setUint16(6,0,true); // disk with cd
        ev.setUint16(8,entries.length,true);
        ev.setUint16(10,entries.length,true);
        ev.setUint32(12,cdSize,true);
        ev.setUint32(16,cdOffset,true);
        ev.setUint16(20,0,true); // comment
        
        // Combine all parts
        const totalSize=offset+cdSize+22;
        const result=new Uint8Array(totalSize);
        let pos=0;
        for(const e of entries){
          result.set(e.header,pos);pos+=e.header.length;
          result.set(e.data,pos);pos+=e.data.length;
        }
        for(const cd of cdEntries){result.set(cd,pos);pos+=cd.length;}
        result.set(eocd,pos);
        
        return new Blob([result],{type:"application/zip"});
      }
    },

    async zip(){
      if(!this._started) return this._warn("Not started!");

      this._note("📦 Preparing ZIP...");
      
      try{
        this._snapshotHTML("_snapshots/final.html");
        this._captureStorage();
        this._captureAllResources();
      }catch{}

      const files=[];
      const addFile=(name,data)=>files.push({name:`${this._host}/${name}`,data});

      // Manifest with full details
      addFile("manifest.json",JSON.stringify({
        host:this._host,
        origin:this._origin,
        url:location.href,
        title:document.title,
        started:this._startTime,
        zipped:new Date().toISOString(),
        files:this._files.size,
        httpRequests:this._httpLogs.length,
        websocketMessages:this._wsLogs.length,
        websocketConnections:[...this._wsConnections.values()].map(c=>({...c,_ws:undefined})),
        seenUrls:[...this._seenUrls],
        notes:this._notes,
        errors:this._errors
      },null,2));

      // Full HTTP traffic log
      addFile("traffic/http.json",JSON.stringify(this._httpLogs,null,2));
      
      // WebSocket messages - both raw and parsed
      addFile("traffic/websocket.json",JSON.stringify(this._wsLogs,null,2));
      addFile("traffic/websocket.jsonl",this._wsLogs.map(j=>JSON.stringify(j)).join("\n"));
      
      // Separate files for IN/OUT
      const wsIn=this._wsLogs.filter(l=>l.dir==="IN");
      const wsOut=this._wsLogs.filter(l=>l.dir==="OUT");
      addFile("traffic/ws_incoming.json",JSON.stringify(wsIn,null,2));
      addFile("traffic/ws_outgoing.json",JSON.stringify(wsOut,null,2));
      
      // Extract unique events
      const events={};
      this._wsLogs.forEach(l=>{
        const ev=l.parsed?.event||l.event;
        if(ev){
          if(!events[ev]) events[ev]=[];
          events[ev].push(l);
        }
      });
      addFile("traffic/ws_events.json",JSON.stringify(events,null,2));
      
      // Connection details
      addFile("traffic/ws_connections.json",JSON.stringify(
        [...this._wsConnections.values()].map(c=>({...c,_ws:undefined})),null,2
      ));

      // All captured files
      this._note(`📁 Adding ${this._files.size} files to ZIP...`);
      for(const [p,f] of this._files) addFile(p,f.data);

      this._note("🗜️ Creating ZIP (embedded, no CDN)...");
      const blob=await this._miniZip.create(files);
      const a=document.createElement("a");
      a.href=URL.createObjectURL(blob);
      a.download=`${this._host}_${Date.now()}.zip`;
      a.click();

      this._note(`✅ ZIP downloaded! (${(blob.size/1024/1024).toFixed(2)} MB)`);
      
      // Optionally clear after download
      // this._clearPersistence();
    },

    // Export raw data (for manual save/restore)
    exportData(){
      return {
        sessionId:this._sessionId,
        started:this._startTime,
        wsLogs:this._wsLogs,
        httpLogs:this._httpLogs,
        files:[...this._files.entries()],
        connections:[...this._wsConnections.values()].map(c=>({...c,_ws:undefined}))
      };
    },

    // Import data from another session
    importData(data){
      if(data.wsLogs) this._wsLogs.push(...data.wsLogs);
      if(data.httpLogs) this._httpLogs.push(...data.httpLogs);
      if(data.files) data.files.forEach(([k,v])=>this._files.set(k,v));
      this._note(`📥 Imported ${data.wsLogs?.length||0} WS msgs, ${data.httpLogs?.length||0} HTTP reqs`);
    },

    // Generate a bookmarklet to re-run the script
    bookmarklet(){
      // Store script URL or inline code in cookie for auto-reload
      const scriptUrl=document.currentScript?.src||"";
      if(scriptUrl){
        console.log(`%c📌 BOOKMARKLET (drag to bookmarks bar):%c
javascript:(function(){var s=document.createElement('script');s.src='${scriptUrl}';document.head.appendChild(s);})();`,
          "color:#22c55e;font-weight:bold","color:#fbbf24;font-size:12px;font-family:monospace");
      }else{
        console.log(`%c📌 To persist across pages, use a browser extension like Tampermonkey
Or paste this script in console on each page (data will be restored automatically)`,
          "color:#fbbf24;font-weight:bold");
      }
      console.log(`%c💡 TIP: Your captured data IS saved! Just re-run the script on the new page.`,"color:#22c55e");
    }
  };

  // ═══════════════════════════════════════════════════════════
  // AUTO-INJECT ON NAVIGATION (experimental)
  // ═══════════════════════════════════════════════════════════
  // Try to persist script across soft navigations (SPA)
  const _persistAcrossNavigation=()=>{
    // Hook pushState/replaceState for SPA navigation
    const origPush=history.pushState;
    const origReplace=history.replaceState;
    
    history.pushState=function(...args){
      CAPTURE._save();
      CAPTURE._note(`📍 Navigation: pushState to ${args[2]||'?'}`);
      return origPush.apply(this,args);
    };
    
    history.replaceState=function(...args){
      CAPTURE._save();
      return origReplace.apply(this,args);
    };
    
    // Listen for popstate (back/forward)
    window.addEventListener("popstate",()=>{
      CAPTURE._save();
      CAPTURE._note("📍 Navigation: popstate");
    });
    
    // Save before ANY navigation
    window.addEventListener("beforeunload",()=>{
      CAPTURE._save();
    });
    
    // For hard navigations: store script location in cookie
    const scriptSrc=document.currentScript?.src;
    if(scriptSrc){
      CAPTURE._setCookie("__capture_script",scriptSrc,7);
    }
  };

  // ═══════════════════════════════════════════════════════════
  // TRY TO AUTO-LOAD IF WE HAVE A SAVED SESSION
  // ═══════════════════════════════════════════════════════════
  const _checkAutoRestore=()=>{
    const savedSession=CAPTURE._getCookie("__capture_active");
    const hasData=window.name?.startsWith("__CAPTURE__");
    
    if(savedSession&&hasData&&!window.CAPTURE?._started){
      console.log("%c🔄 CAPTURE: Found saved session! Auto-restoring...","color:#22c55e;font-weight:bold");
      return true;
    }
    return false;
  };

  window.CAPTURE=CAPTURE;
  
  // Also expose quick exploit helper
  window.EXPLOIT = {
    // Quick word count spoof
    words: (n=1000000) => {
      const events = ["participant.updateState","server.updateParticipantState","client.updateProgress","typing.update"];
      events.forEach(e => {
        if(CAPTURE._socketIO) CAPTURE._socketIO.emit(e, {wordCount:n,words:n,progress:n,characters:n*5});
      });
      console.log(`🔥 Sent ${n} words`);
    },
    // Quick vote
    vote: (times=1) => {
      for(let i=0;i<times;i++){
        ["participant.vote","client.vote","vote"].forEach(e => {
          if(CAPTURE._socketIO) CAPTURE._socketIO.emit(e, {});
        });
      }
      console.log(`🗳️ Voted ${times}x`);
    },
    // View all captured events
    events: () => {
      const evs = {};
      CAPTURE._wsLogs.forEach(l => {
        const e = l.parsed?.event || l.event;
        if(e) evs[e] = (evs[e]||0) + 1;
      });
      console.table(evs);
    }
  };
  
  console.log(`%c🔥 CAPTURE v3 - AUTO-STARTED 🔥
%c═══════════════════════════════════════════════════
%c🌐 PERSISTS ACROSS SUBDOMAINS! Re-run on each page.
%c   Data auto-restores when you paste script again.
%c═══════════════════════════════════════════════════
%cCAPTURE.watch(n)      %c→ See last n WS messages
%cCAPTURE.connections() %c→ List all WS connections + stats
%cCAPTURE.allEvents()   %c→ List all unique events
%cCAPTURE.search(term)  %c→ Search all messages
%cCAPTURE.http(n)       %c→ See HTTP traffic
%cCAPTURE.stats()       %c→ Show capture statistics
%cCAPTURE.zip()         %c→ ⬇️ DOWNLOAD EVERYTHING
%cCAPTURE.stop()        %c→ Stop & clear all data
%cCAPTURE.bookmarklet() %c→ Get bookmarklet for easy re-run
%c═══════════════════════════════════════════════════
%cEXPLOIT.words(n)  %c→ Fake word count
%cEXPLOIT.vote(n)   %c→ Spam votes`,
    "color:#22c55e;font-weight:800;font-size:16px",
    "color:#666",
    "color:#fbbf24;font-weight:bold",
    "color:#fbbf24",
    "color:#666",
    "color:#fff","color:#888",
    "color:#fff","color:#888",
    "color:#fff","color:#888",
    "color:#fff","color:#888",
    "color:#fff","color:#888",
    "color:#fff","color:#888",
    "color:#0f0;font-weight:bold","color:#0f0",
    "color:#f66","color:#888",
    "color:#ff0","color:#888",
    "color:#666",
    "color:#f0f","color:#888",
    "color:#f0f","color:#888"
  );
  
  // ═══ AUTO-START CAPTURE ═══
  _persistAcrossNavigation();
  
  // Show if data was restored
  if(_checkAutoRestore()){
    console.log("%c✅ Previous session data found and will be restored!","color:#22c55e;font-weight:bold;font-size:14px");
  }
  
  CAPTURE.run();
})();
