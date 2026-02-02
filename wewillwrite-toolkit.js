/**
 * WeWillWrite Toolkit v3 - Game Analysis & Observation Tools
 * 
 * ⚠️ IMPORTANT: This game is SERVER-AUTHORITATIVE
 * The server validates all game logic. Client-side manipulation does NOT
 * affect actual game outcomes. Word counts, votes, and winners are all
 * calculated server-side.
 * 
 * This toolkit is for:
 * - Observing game traffic
 * - Understanding the protocol  
 * - Educational/research purposes
 */

(function() {
  'use strict';
  
  // ========== STORAGE ==========
  const WWW = {
    captured: {
      texts: [],
      votes: [],
      states: [],
      events: []
    },
    socket: null,
    emit: null
  };
  
  // ========== SOCKET HOOK ==========
  function hookSocket() {
    // Find the Socket.IO socket
    const frames = [window];
    for (let i = 0; i < window.frames.length; i++) {
      try { frames.push(window.frames[i]); } catch(e) {}
    }
    
    for (const frame of frames) {
      try {
        // Check for socket in various locations
        const locations = [
          frame.io && frame.io.sockets,
          frame.__SOCKET__,
          frame.socket
        ];
        
        // Hook Socket.IO if found
        if (frame.io && typeof frame.io === 'function') {
          const originalIo = frame.io;
          frame.io = function() {
            const socket = originalIo.apply(this, arguments);
            WWW.socket = socket;
            hookSocketInstance(socket);
            return socket;
          };
          console.log('[WWW] Hooked io() constructor');
        }
      } catch(e) {}
    }
    
    // Also try to find existing socket by scanning globals
    setTimeout(findExistingSocket, 1000);
    setTimeout(findExistingSocket, 3000);
    setTimeout(findExistingSocket, 5000);
  }
  
  function findExistingSocket() {
    // Look for Socket.IO manager instances
    try {
      const managers = Object.values(window).filter(v => 
        v && typeof v === 'object' && v.nsps && v.engine
      );
      
      for (const mgr of managers) {
        for (const nsp of Object.values(mgr.nsps)) {
          if (nsp && nsp.emit && !nsp._www_hooked) {
            hookSocketInstance(nsp);
            WWW.socket = nsp;
            console.log('[WWW] Found existing socket:', nsp.id);
          }
        }
      }
    } catch(e) {}
  }
  
  function hookSocketInstance(socket) {
    if (!socket || socket._www_hooked) return;
    socket._www_hooked = true;
    
    // Store original emit
    const originalEmit = socket.emit.bind(socket);
    WWW.emit = originalEmit;
    
    // Hook emit (outgoing)
    socket.emit = function(event, ...args) {
      const entry = { dir: 'OUT', event, args, time: Date.now() };
      WWW.captured.events.push(entry);
      
      // Special captures
      if (event === 'server.submitText') {
        WWW.captured.texts.push({ text: args[0]?.text, time: Date.now() });
      }
      if (event === 'server.submitVote') {
        WWW.captured.votes.push({ to: args[0]?.to, points: args[0]?.points, time: Date.now() });
      }
      
      console.log('[WWW→]', event, args);
      return originalEmit(event, ...args);
    };
    
    // Hook onAny (incoming)
    if (socket.onAny) {
      socket.onAny((event, ...args) => {
        const entry = { dir: 'IN', event, args, time: Date.now() };
        WWW.captured.events.push(entry);
        
        // Capture state updates
        if (event === 'participant.setSessionState' || event === 'participant.overrideState') {
          WWW.captured.states.push({ state: args[0]?.state, time: Date.now() });
        }
        
        console.log('[WWW←]', event, args);
      });
    }
    
    console.log('[WWW] Socket hooked successfully!', socket.id || '(connecting)');
  }
  
  // ========== API ==========
  
  // View current game state
  WWW.state = function() {
    if (WWW.captured.states.length === 0) {
      console.log('No state captured yet. Play the game to capture state.');
      return null;
    }
    const latest = WWW.captured.states[WWW.captured.states.length - 1];
    console.log('[WWW] Current State:', latest.state);
    return latest.state;
  };
  
  // View all captured events
  WWW.events = function() {
    console.table(WWW.captured.events.map(e => ({
      dir: e.dir,
      event: e.event,
      time: new Date(e.time).toISOString()
    })));
    return WWW.captured.events;
  };
  
  // View all text submissions
  WWW.texts = function() {
    console.table(WWW.captured.texts);
    return WWW.captured.texts;
  };
  
  // View all vote submissions
  WWW.votes = function() {
    console.table(WWW.captured.votes);
    return WWW.captured.votes;
  };
  
  // Send raw event (for testing/research only - won't affect actual game)
  WWW.send = function(event, data) {
    if (!WWW.socket) {
      console.error('[WWW] No socket found. Start a game first.');
      return false;
    }
    console.log('[WWW] Sending:', event, data);
    WWW.socket.emit(event, data);
    return true;
  };
  
  // ========== UTILITIES ==========
  
  // Find the textarea (Svelte app structure)
  function getTextarea() {
    // Try multiple selectors
    const selectors = [
      'textarea',
      'textarea[maxlength="1650"]',
      'main textarea',
      'div textarea'
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  }
  
  // Trigger input on textarea (works with Svelte)
  function triggerInput(textarea, value) {
    // Set value using native setter to trigger Svelte reactivity
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    nativeInputValueSetter.call(textarea, value);
    
    // Fire events that Svelte listens for
    textarea.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    textarea.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, data: value }));
  }
  
  // Instant paste - just dump text immediately
  WWW.paste = function(text) {
    const textarea = getTextarea();
    if (!textarea) {
      console.error('[WWW] No textarea found! Are you in the writing phase?');
      return false;
    }
    
    textarea.focus();
    triggerInput(textarea, text);
    
    console.log('[WWW] Pasted', text.split(/\s+/).length, 'words');
    return true;
  };
  
  // Repeat paste N times with delay
  WWW.spam = function(times, words, delayMs) {
    times = times || 10;
    words = words || 500;
    delayMs = delayMs || 1500; // 1.5 sec between pastes (server debounce is ~1s)
    
    let count = 0;
    console.log('[WWW] Spamming', times, 'times with', words, 'words each...');
    
    const timer = setInterval(() => {
      if (count >= times) {
        clearInterval(timer);
        console.log('[WWW] Spam complete!', times, 'pastes done');
        return;
      }
      
      WWW.paste(WWW.lorem(words));
      count++;
      console.log('[WWW] Paste', count, '/', times);
    }, delayMs);
    
    return timer; // clearInterval(timer) to stop
  };
  
  // Auto-type text (types into the textarea, triggers real submit)
  // Set instant=true to paste all at once, or use high WPM for fast typing
  WWW.autoType = function(text, wpm, instant) {
    const textarea = getTextarea();
    if (!textarea) {
      console.error('[WWW] No textarea found. Are you in the writing phase?');
      return false;
    }
    
    textarea.focus();
    
    // Instant mode - paste everything at once
    if (instant || wpm === 0) {
      triggerInput(textarea, text);
      console.log('[WWW] Instant paste complete!', text.split(/\s+/).length, 'words');
      return true;
    }
    
    wpm = wpm || 5000; // Default 5000 WPM (super fast)
    const words = text.split(' ');
    const msPerWord = 60000 / wpm;
    const chunkSize = Math.max(1, Math.floor(wpm / 200)); // Type multiple words per tick
    let i = 0;
    
    console.log('[WWW] Auto-typing', words.length, 'words at', wpm, 'WPM...');
    
    const timer = setInterval(() => {
      if (i >= words.length) {
        clearInterval(timer);
        console.log('[WWW] Auto-type complete!');
        return;
      }
      
      i = Math.min(i + chunkSize, words.length);
      triggerInput(textarea, words.slice(0, i).join(' '));
    }, msPerWord * chunkSize);
    
    return timer;
  };
  
  // Generate lorem ipsum text
  WWW.lorem = function(wordCount) {
    wordCount = wordCount || 100;
    const words = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua ut enim ad minim veniam quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur excepteur sint occaecat cupidatat non proident sunt in culpa qui officia deserunt mollit anim id est laborum'.split(' ');
    const result = [];
    for (let i = 0; i < wordCount; i++) {
      result.push(words[i % words.length]);
    }
    return result.join(' ');
  };
  
  // Download captured data
  WWW.download = function() {
    const data = JSON.stringify(WWW.captured, null, 2);
    const blob = new Blob([data], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'wewillwrite-capture-' + Date.now() + '.json';
    a.click();
    URL.revokeObjectURL(url);
    console.log('[WWW] Downloaded capture data');
  };
  
  // ========== EXPERIMENTAL (won't affect real game) ==========
  
  // Try to send a text submission
  WWW.tryText = function(text) {
    console.warn('[WWW] ⚠️ Server validates text - this won\'t fake word count');
    return WWW.send('server.submitText', { text: text });
  };
  
  // Try to send a vote
  WWW.tryVote = function(candidateId, points) {
    console.warn('[WWW] ⚠️ Server validates votes - this may be rejected');
    return WWW.send('server.submitVote', { to: candidateId, points: points || 1 });
  };
  
  // ========== INIT ==========
  hookSocket();
  
  window.WWW = WWW;
  
  console.log(`
╔═══════════════════════════════════════════════════════════════╗
║  WeWillWrite Toolkit v3 - Game Analysis Tools                 ║
╠═══════════════════════════════════════════════════════════════╣
║  Fast Typing:                                                 ║
║    WWW.paste(WWW.lorem(500))  - Instant 500 words             ║
║    WWW.spam(10, 500)          - Paste 10x with 500 words      ║
║    WWW.spam(5, 300, 2000)     - 5x, 300 words, 2sec delay     ║
║                                                               ║
║  Other Commands:                                              ║
║    WWW.state()    - View game state                           ║
║    WWW.events()   - View socket events                        ║
║    WWW.download() - Save captured data                        ║
╚═══════════════════════════════════════════════════════════════╝
`);
  
})();
