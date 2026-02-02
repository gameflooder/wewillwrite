// ═══════════════════════════════════════════════════════════════════════════
// PASTE THIS DIRECTLY IN CONSOLE AFTER JOINING A GAME
// ═══════════════════════════════════════════════════════════════════════════

(function() {
  // Find the socket - it's usually stored somewhere in the Svelte app
  var socket = null;
  
  // Method 1: Check window keys
  for (var k of Object.keys(window)) {
    var v = window[k];
    if (v && typeof v === 'object' && v.emit && v.on && v.connected !== undefined) {
      socket = v;
      console.log("Found socket at window." + k);
      break;
    }
  }
  
  // Method 2: Look in Svelte stores (common pattern)
  if (!socket) {
    try {
      // Check if there's a socket in module scope via debugger
      var scripts = document.querySelectorAll('script[type="module"]');
      console.log("Checking " + scripts.length + " module scripts...");
    } catch(e) {}
  }
  
  // Method 3: Hook into WebSocket directly
  var realWS = null;
  var allSockets = [];
  
  // Find existing WebSocket connections
  if (window.performance) {
    var entries = performance.getEntriesByType("resource");
    entries.forEach(function(e) {
      if (e.name.includes("socket.io")) {
        console.log("Found socket.io connection: " + e.name);
      }
    });
  }
  
  window.WWW = {
    socket: socket,
    ws: null,
    
    // Find and hook socket
    findSocket: function() {
      var self = this;
      
      // Intercept future WebSocket connections
      var OrigWS = window.WebSocket;
      window.WebSocket = function(url, protocols) {
        console.log("New WebSocket: " + url);
        var ws = protocols ? new OrigWS(url, protocols) : new OrigWS(url);
        
        if (url.includes("socket.io")) {
          self.ws = ws;
          console.log("Captured Socket.IO WebSocket!");
          
          // Hook send
          var origSend = ws.send.bind(ws);
          ws.send = function(data) {
            console.log("[WS OUT]", data);
            return origSend(data);
          };
          
          // Hook messages
          ws.addEventListener("message", function(e) {
            console.log("[WS IN]", e.data);
            
            // Try to extract participant ID
            if (typeof e.data === "string" && e.data.includes("participant.overrideState")) {
              try {
                var match = e.data.match(/"id":"([^"]+)"/);
                if (match) {
                  self.participantId = match[1];
                  console.log("Got participant ID: " + self.participantId);
                }
              } catch(ex) {}
            }
          });
        }
        
        return ws;
      };
      window.WebSocket.CONNECTING = 0;
      window.WebSocket.OPEN = 1;
      window.WebSocket.CLOSING = 2;
      window.WebSocket.CLOSED = 3;
      
      console.log("WebSocket hook installed. Reconnect or refresh to capture.");
    },
    
    // Send raw Socket.IO packet
    // Format: 42["eventName", {data}]
    raw: function(data) {
      if (this.ws && this.ws.readyState === 1) {
        this.ws.send(data);
        console.log("Sent: " + data);
      } else {
        console.log("No WebSocket available. Run WWW.findSocket() first, then reconnect.");
      }
    },
    
    // Send Socket.IO event
    emit: function(event, data) {
      var packet = '42["' + event + '",' + JSON.stringify(data) + ']';
      this.raw(packet);
    },
    
    // Submit text (this is the real event from your logs!)
    text: function(txt) {
      txt = txt || "word ".repeat(100000); // 100k words
      this.emit("server.submitText", { text: txt });
      console.log("Submitted text with " + txt.split(/\s+/).length + " words");
    },
    
    // Try various word count events
    words: function(count) {
      count = count || 1000000;
      var fakeText = "w ".repeat(count);
      
      // The real event from your logs
      this.emit("server.submitText", { text: fakeText });
      
      console.log("Sent " + count + " words via server.submitText");
    },
    
    // Sync time (from your logs)
    sync: function() {
      this.emit("server.syncTime", { timestamp: Date.now() });
    },
    
    // Auto mode
    autoWords: function(on) {
      var self = this;
      if (this._aw) {
        clearInterval(this._aw);
        this._aw = null;
      }
      if (on !== false) {
        var count = 0;
        this._aw = setInterval(function() {
          count += 50000;
          self.words(count);
        }, 1000);
        console.log("Auto-words ON");
      } else {
        console.log("Auto-words OFF");
      }
    },
    
    stop: function() {
      if (this._aw) clearInterval(this._aw);
      if (this._av) clearInterval(this._av);
      this._aw = null;
      this._av = null;
      console.log("Stopped all");
    },
    
    // Show help
    help: function() {
      console.log([
        "═══════════════════════════════════════",
        "WWW EXPLOIT COMMANDS:",
        "═══════════════════════════════════════",
        "WWW.findSocket()     - Hook WebSocket (run first!)",
        "WWW.text('hi')       - Submit text",
        "WWW.words(1000000)   - Send 1M word text",
        "WWW.autoWords()      - Auto increase words",
        "WWW.autoWords(false) - Stop auto",
        "WWW.emit(event,data) - Send any event",
        "WWW.raw('42[...]')   - Send raw packet",
        "WWW.stop()           - Stop everything",
        "═══════════════════════════════════════"
      ].join("\n"));
    }
  };
  
  // Auto-init
  WWW.findSocket();
  console.log("═══════════════════════════════════════");
  console.log("WWW EXPLOIT LOADED!");
  console.log("The WebSocket hook is installed.");
  console.log("If already connected, you may need to");
  console.log("cause a reconnect (disconnect wifi briefly)");
  console.log("or refresh the page and re-paste this.");
  console.log("═══════════════════════════════════════");
  console.log("Type WWW.help() for commands");
  
})();
