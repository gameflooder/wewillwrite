/**
 * WeWillWrite Flooder - Backend Server
 * Run with: node server.js
 * Then use cloudflared: cloudflared tunnel --url http://localhost:8080
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const PORT = 8080;

// Debug logging helper
function debug(msg, data = null) {
  const timestamp = new Date().toISOString().slice(11, 23);
  if (data) {
    console.log(`[${timestamp}] [DEBUG] ${msg}`, typeof data === 'object' ? JSON.stringify(data, null, 2) : data);
  } else {
    console.log(`[${timestamp}] [DEBUG] ${msg}`);
  }
}

function info(msg) {
  const timestamp = new Date().toISOString().slice(11, 23);
  console.log(`[${timestamp}] [INFO] ${msg}`);
}

function error(msg, err = null) {
  const timestamp = new Date().toISOString().slice(11, 23);
  console.log(`[${timestamp}] [ERROR] ${msg}${err ? ': ' + err.message : ''}`);
}

// Allowed target hosts
const ALLOWED_HOSTS = [
  'join.wewillwrite.com',
  /^server\d+\.wewillwrite\.com$/  // server01, server02, etc.
];

// Simple request helper
function proxyRequest(targetUrl, method, headers, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(targetUrl);
    const options = {
      hostname: url.hostname,
      port: 443,
      path: url.pathname + url.search,
      method: method,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': headers['user-agent'] || 'Mozilla/5.0',
        'Accept': 'application/json',
        ...Object.fromEntries(
          Object.entries(headers).filter(([k]) => 
            !['host', 'origin', 'referer', 'connection', 'content-length'].includes(k.toLowerCase())
          )
        )
      }
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });

    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

// Playwright: Join game and capture tokens
async function joinWithPlaywright(pin, firstName, lastName) {
  debug('=== Starting Playwright Join ===' );
  debug(`PIN: ${pin}, Name: ${firstName} ${lastName}`);
  
  info('Launching headless browser...');
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  debug('Browser launched successfully');
  
  let result = {};
  let serverHost = null;
  
  // Log ALL network requests for debugging
  page.on('request', (request) => {
    if (request.url().includes('wewillwrite')) {
      debug(`[REQ] ${request.method()} ${request.url()}`);
    }
  });
  
  // Intercept network to capture tokens
  page.on('response', async (response) => {
    const url = response.url();
    
    if (url.includes('wewillwrite') && !url.includes('.js') && !url.includes('.css')) {
      debug(`[RES] ${response.status()} ${url}`);
    }
    
    // Capture server from any request to serverXX.wewillwrite.com
    const serverMatch = url.match(/https:\/\/(server\d+)\.wewillwrite\.com/);
    if (serverMatch) {
      serverHost = serverMatch[1] + '.wewillwrite.com';
    }
    
    // Capture register response with tokens - check SvelteKit form actions too
    if (url.includes('/match/register') || url.includes('/match/identify') || url.includes('registerNewParticipant') || url.includes('?/pin') || url.includes('?/identify')) {
      try {
        const text = await response.text();
        debug(`[DATA] Response: ${text.slice(0, 500)}`);
        
        // Look for serverHost in the response (SvelteKit format)
        const serverHostMatch = text.match(/server\d+\.wewillwrite\.com/);
        if (serverHostMatch && !serverHost) {
          serverHost = serverHostMatch[0];
          debug(`[DATA] Found serverHost: ${serverHost}`);
        }
        
        // SvelteKit returns data in a special format, try to parse it
        let data;
        try {
          data = JSON.parse(text);
        } catch (e) {
          // SvelteKit might use a different format
        }
        
        // Look for tokens in the response text directly
        const matchTokenMatch = text.match(/"matchToken"\s*:\s*"([^"]+)"/);
        const deviceTokenMatch = text.match(/"deviceToken"\s*:\s*"([^"]+)"/);
        
        if (matchTokenMatch) {
          result.matchToken = matchTokenMatch[1];
          debug('[DATA] Found matchToken!');
        }
        if (deviceTokenMatch) {
          result.deviceToken = deviceTokenMatch[1];
          debug('[DATA] Found deviceToken!');
        }
        
        // Also try structured data
        if (data) {
          if (data.matchToken) {
            result.matchToken = data.matchToken;
            result.matchTokenExpiresAt = data.matchTokenExpiresAt;
          }
          if (data.deviceToken) {
            result.deviceToken = data.deviceToken;
          }
        }
      } catch (e) {
        debug(`[TOKEN] Parse error: ${e.message}`);
      }
    }
  });
  
  try {
    // Go to join page
    info('Opening join.wewillwrite.com...');
    await page.goto('https://join.wewillwrite.com/', { waitUntil: 'domcontentloaded', timeout: 10000 });
    await page.waitForTimeout(500);
    debug('Page loaded successfully');
    
    // Enter PIN digits using exact IDs from source: pin-digit-0 through pin-digit-5
    info(`Entering PIN: ${pin}...`);
    const pinDigits = pin.toString().padStart(6, '0').split('');
    
    for (let i = 0; i < 6; i++) {
      const input = page.locator(`#pin-digit-${i}`);
      await input.fill(pinDigits[i]);
      await page.waitForTimeout(30);
    }
    
    // The form auto-submits or we need to press Enter on the last input
    debug('Submitting PIN (pressing Enter)...');
    await page.keyboard.press('Enter');
    
    // Wait for name form to appear
    info('Waiting for name form...');
    try {
      await page.waitForSelector('input[name="givenName"]', { timeout: 8000 });
      info('Name form appeared!');
    } catch (e) {
      debug('Name form not found after timeout, checking page...');
    }
    
    // Log current URL
    debug(`Current URL: ${page.url()}`);
    
    // Check page content for what form we're on
    const pageContent = await page.content();
    debug(`Page content length: ${pageContent.length} chars`);
    
    if (pageContent.includes('givenName') || pageContent.includes('First name') || pageContent.includes('familyName')) {
      info('Found name form, filling...');
      
      // Try exact selectors for name inputs
      try {
        await page.fill('input[name="givenName"]', firstName);
        await page.fill('input[name="familyName"]', lastName || firstName);  // Use firstName as lastName if not provided
        debug(`Filled name fields: ${firstName} / ${lastName || firstName}`);
      } catch (e) {
        debug(`Name fill error: ${e.message}`);
        // Try alternate selectors
        const inputs = page.locator('input[type="text"]');
        const count = await inputs.count();
        debug(`Found ${count} text inputs, trying alternate method`);
        if (count >= 2) {
          await inputs.nth(0).fill(firstName);
          await inputs.nth(1).fill(lastName || firstName);
        }
      }
      
      // Submit name form and wait for the API calls to serverXX.wewillwrite.com
      info('Submitting name form...');
      
      // Set up promise to wait for the register API call
      const registerPromise = page.waitForResponse(
        response => response.url().includes('wewillwrite.com/match/register') || 
                    response.url().includes('wewillwrite.com/match/identify') ||
                    response.url().includes('registerNewParticipant'),
        { timeout: 15000 }
      ).catch(() => null);
      
      // Try multiple ways to submit the form
      let submitted = false;
      
      // Method 1: Focus on familyName input and press Enter
      try {
        await page.locator('input[name="familyName"]').focus();
        await page.keyboard.press('Enter');
        debug('Method 1: Pressed Enter on familyName field');
        submitted = true;
      } catch (e) {
        debug(`Method 1 failed: ${e.message}`);
      }
      
      // Method 2: If that didn't work, try clicking any button
      if (!submitted) {
        try {
          const buttons = page.locator('button');
          const count = await buttons.count();
          debug(`Method 2: Found ${count} buttons`);
          for (let i = 0; i < count; i++) {
            const btn = buttons.nth(i);
            if (await btn.isVisible()) {
              await btn.click();
              debug(`Method 2: Clicked button ${i}`);
              submitted = true;
              break;
            }
          }
        } catch (e) {
          debug(`Method 2 failed: ${e.message}`);
        }
      }
      
      // Method 3: Tab to button and press Enter
      if (!submitted) {
        await page.keyboard.press('Tab');
        await page.keyboard.press('Enter');
        debug('Method 3: Tab + Enter');
      }
      
      // Wait for the API response
      const apiResponse = await registerPromise;
      if (apiResponse) {
        info(`Got API response: ${apiResponse.url()}`);
        serverHost = apiResponse.url().match(/server\d+\.wewillwrite\.com/)?.[0] || serverHost;
        debug(`Server host detected: ${serverHost}`);
      } else {
        debug('No API response received');
      }
      
      // Wait for the registration request to complete and redirect to game
      info('Waiting for game to load (3s)...');
      await page.waitForTimeout(3000);
    } else if (pageContent.includes('error') || pageContent.includes('Error') || pageContent.includes('invalid')) {
      error('Error detected on page');
    } else {
      debug('Unknown page state - checking content...');
    }
    
    // Wait for game to load and tokens to be captured
    info('Waiting for game connection...');
    await page.waitForTimeout(3000);
    
    // Extract tokens from the page's JavaScript context
    debug('Extracting tokens from page localStorage/sessionStorage...');
    const extractedData = await page.evaluate(() => {
      const data = {};
      
      // Check localStorage
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        const value = localStorage.getItem(key);
        if (value && (key.includes('token') || key.includes('Token') || value.includes('eyJ'))) {
          data[key] = value;
        }
      }
      
      // Check sessionStorage
      for (let i = 0; i < sessionStorage.length; i++) {
        const key = sessionStorage.key(i);
        const value = sessionStorage.getItem(key);
        if (value && (key.includes('token') || key.includes('Token') || value.includes('eyJ'))) {
          data['session_' + key] = value;
        }
      }
      
      // Try to find socket in window
      if (window.__socket) {
        data.socketId = window.__socket.id;
      }
      
      // Look for tokens in any global state
      try {
        // Try common patterns
        const scripts = document.querySelectorAll('script');
        for (const script of scripts) {
          const text = script.textContent;
          if (text.includes('matchToken')) {
            const match = text.match(/"matchToken"\s*:\s*"([^"]+)"/);
            if (match) data.matchTokenFromScript = match[1];
          }
        }
      } catch (e) {}
      
      return data;
    });
    
    debug('Extracted data:', extractedData);
    
    // Check if we captured tokens from network or page
    if (!result.matchToken) {
      debug('No matchToken found yet, searching extracted data...');
      // Look in extracted data
      for (const [key, value] of Object.entries(extractedData)) {
        if (typeof value === 'string' && value.startsWith('eyJ')) {
          // JWT token - check if it's a match token
          try {
            const payload = JSON.parse(atob(value.split('.')[1]));
            debug(`JWT payload from ${key}:`, payload);
            if (payload.pin || payload.role === 'participant') {
              result.matchToken = value;
              info(`Found matchToken in ${key}`);
            } else if (payload.sub && !result.deviceToken) {
              result.deviceToken = value;
              info(`Found deviceToken in ${key}`);
            }
          } catch (e) {
            debug(`Failed to parse JWT from ${key}`);
          }
        }
      }
    }
    
    result.serverHost = serverHost;
    result.extractedData = extractedData;
    
    if (serverHost) {
      let team = null;
      try {
        team = await page.evaluate(() => {
          const html = document.documentElement.innerHTML.toLowerCase();
          if (html.includes('team red') || html.includes('team-red') || html.includes('teamred') || html.includes('"red"')) return 'Red';
          if (html.includes('team blue') || html.includes('team-blue') || html.includes('teamblue') || html.includes('"blue"')) return 'Blue';
          if (html.includes('team green') || html.includes('team-green') || html.includes('teamgreen') || html.includes('"green"')) return 'Green';
          if (html.includes('team yellow') || html.includes('team-yellow') || html.includes('teamyellow') || html.includes('"yellow"')) return 'Yellow';
          const teamEl = document.querySelector('[class*="team"]');
          if (teamEl) {
            const text = teamEl.textContent.toLowerCase();
            if (text.includes('red')) return 'Red';
            if (text.includes('blue')) return 'Blue';
            if (text.includes('green')) return 'Green';
            if (text.includes('yellow')) return 'Yellow';
          }
          const colored = document.querySelector('[style*="background"]');
          if (colored) {
            const style = colored.getAttribute('style');
            if (style.includes('#ef4444') || style.includes('rgb(239')) return 'Red';
            if (style.includes('#3b82f6') || style.includes('rgb(59')) return 'Blue';
            if (style.includes('#22c55e') || style.includes('rgb(34')) return 'Green';
            if (style.includes('#eab308') || style.includes('rgb(234')) return 'Yellow';
          }
          const all = document.body.innerText.toLowerCase();
          if (all.match(/\bteam\s*:?\s*red\b/)) return 'Red';
          if (all.match(/\bteam\s*:?\s*blue\b/)) return 'Blue';
          if (all.match(/\bteam\s*:?\s*green\b/)) return 'Green';
          if (all.match(/\bteam\s*:?\s*yellow\b/)) return 'Yellow';
          return null;
        });
        if (team) info(`Team: ${team}`);
      } catch (e) {}
      
      // Store the page for later control (paste/spam)
      const sessionId = Date.now().toString() + Math.random().toString(36).slice(2, 6);
      activeSessions.set(sessionId, { page, browser, serverHost, team });
      result.sessionId = sessionId;
      result.team = team;
      result.success = true;
      info(`✓ JOINED! Session: ${sessionId}, Server: ${serverHost}`);
      debug('Browser kept open for control');
      debug('Active sessions count:', activeSessions.size);
      
      // Don't close browser - keep it for paste/spam control
      return result;
    }
    
    // If we get here without serverHost, try to create a session anyway
    // The browser is still open and might be in the game
    debug('No game server detected in network traffic');
    debug('Checking if we\'re in a game anyway...');
    
    // Check if we have a game-like page
    const isInGame = await page.evaluate(() => {
      // Look for game elements
      return document.querySelector('textarea') !== null ||
             document.body.textContent.includes('Round') ||
             document.body.textContent.includes('waiting');
    });
    
    if (isInGame) {
      const sessionId = Date.now().toString() + Math.random().toString(36).slice(2, 6);
      activeSessions.set(sessionId, { page, browser, serverHost: 'unknown', team: null });
      result.sessionId = sessionId;
      result.success = true;
      info(`\u2713 Session created without server detection: ${sessionId}`);
      debug('Game elements found on page, session created');
      return result;
    }
    
  } catch (err) {
    error('Join failed', err);
    await browser.close();
    throw err;
  }
  
  // Close browser if we didn't store the session
  debug('No game state detected, closing browser');
  await browser.close();
  
  throw new Error('Failed to join game - could not detect game state');
}

// Store active browser sessions for control
const activeSessions = new Map();

// Lorem ipsum generator
function lorem(count) {
  const words = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua ut enim ad minim veniam quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur excepteur sint occaecat cupidatat non proident sunt in culpa qui officia deserunt mollit anim id est laborum'.split(' ');
  const result = [];
  for (let i = 0; i < count; i++) {
    result.push(words[i % words.length]);
  }
  return result.join(' ');
}

// Paste text into active session
async function pasteInSession(sessionId, text) {
  debug(`pasteInSession called: ${sessionId}`);
  const session = activeSessions.get(sessionId);
  if (!session) {
    error(`Session not found: ${sessionId}`);
    throw new Error('Session not found');
  }
  
  const { page } = session;
  
  // Find textarea and paste text
  try {
    const textarea = page.locator('textarea').first();
    await textarea.fill(text);
    const wordCount = text.split(' ').length;
    info(`Pasted ${wordCount} words to session ${sessionId.slice(-6)}`);
    return { success: true, words: wordCount };
  } catch (e) {
    error(`Paste error`, e);
    throw e;
  }
}

// Leave/close session
async function leaveSession(sessionId) {
  debug(`leaveSession called: ${sessionId}`);
  const session = activeSessions.get(sessionId);
  if (!session) {
    debug('Session not found, already closed');
    return { success: true };
  }
  
  try {
    await session.browser.close();
  } catch (e) {
    debug(`Browser close error: ${e.message}`);
  }
  
  activeSessions.delete(sessionId);
  info(`Session ${sessionId} closed`);
  debug('Active sessions remaining:', activeSessions.size);
  return { success: true };
}

// Serve static files and handle API proxy
const server = http.createServer(async (req, res) => {
  // CORS headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://localhost:${PORT}`);
  info(`[${req.method}] ${url.pathname}${url.search ? ' ' + url.search.slice(0, 50) : ''}`);

  // API Proxy routes: /proxy/{host}/{path}
  // e.g., /proxy/server06.wewillwrite.com/match/register
  if (url.pathname.startsWith('/proxy/')) {
    try {
      const pathParts = url.pathname.slice(7).split('/');
      const targetHost = pathParts[0];
      const targetPath = '/' + pathParts.slice(1).join('/');
      debug(`Proxy request: ${targetHost}${targetPath}`);
      
      // Validate host is allowed
      const isAllowed = ALLOWED_HOSTS.some(h => 
        h instanceof RegExp ? h.test(targetHost) : h === targetHost
      );
      
      if (!isAllowed) {
        error(`Blocked host: ${targetHost}`);
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Host not allowed' }));
        return;
      }

      let body = '';
      if (req.method === 'POST') {
        body = await new Promise(resolve => {
          let data = '';
          req.on('data', chunk => data += chunk);
          req.on('end', () => resolve(data));
        });
        debug(`Request body: ${body.slice(0, 200)}`);
      }

      const targetUrl = `https://${targetHost}${targetPath}${url.search}`;
      debug(`Proxying to: ${targetUrl}`);

      const response = await proxyRequest(targetUrl, req.method, req.headers, body);
      
      debug(`Proxy response: ${response.status} (${response.body.length} bytes)`);
      res.writeHead(response.status, { 'Content-Type': 'application/json' });
      res.end(response.body);
    } catch (err) {
      error('Proxy error', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // Playwright join endpoint: /join?pin=123456&firstName=John&lastName=Doe
  if (url.pathname === '/join') {
    const pin = url.searchParams.get('pin');
    const firstName = url.searchParams.get('firstName');
    const lastName = url.searchParams.get('lastName') || '';  // Optional
    
    if (!pin || !firstName) {
      error('Missing pin or firstName');
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing pin or firstName' }));
      return;
    }
    
    info(`[JOIN] PIN=${pin} Name=${firstName} ${lastName}`);
    debug('Starting Playwright join process...');
    
    try {
      const result = await joinWithPlaywright(pin, firstName, lastName);
      debug('Join result:', result);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err) {
      error('Join error', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // Paste text into session: /paste?sessionId=xxx&text=...
  if (url.pathname === '/paste') {
    const sessionId = url.searchParams.get('sessionId');
    const text = url.searchParams.get('text') || lorem(500);
    
    if (!sessionId) {
      error('Missing sessionId');
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing sessionId' }));
      return;
    }
    
    info(`[PASTE] Session=${sessionId.slice(-8)} Words=${text.split(' ').length}`);
    
    try {
      const result = await pasteInSession(sessionId, text);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err) {
      error('Paste error', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // Leave session: /leave?sessionId=xxx
  if (url.pathname === '/leave') {
    const sessionId = url.searchParams.get('sessionId');
    
    info(`[LEAVE] Session=${sessionId}`);
    
    try {
      const result = await leaveSession(sessionId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err) {
      error('Leave error', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // Serve static files
  let filePath = url.pathname === '/' ? '/index.html' : url.pathname;
  filePath = path.join(__dirname, filePath);

  // Security: prevent directory traversal
  if (!filePath.startsWith(__dirname)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  const ext = path.extname(filePath);
  const mimeTypes = {
    '.html': 'text/html',
    '.js': 'application/javascript',
    '.css': 'text/css',
    '.json': 'application/json',
    '.png': 'image/png',
    '.ico': 'image/x-icon'
  };

  fs.readFile(filePath, (err, data) => {
    if (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404);
        res.end('Not Found');
      } else {
        res.writeHead(500);
        res.end('Server Error');
      }
      return;
    }
    res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'text/plain' });
    res.end(data);
  });
});

server.listen(PORT, () => {
  console.log(`
╔═══════════════════════════════════════════════════════════════╗
║  🌊 WeWillWrite Flooder - Backend Server                      ║
╠═══════════════════════════════════════════════════════════════╣
║  Local:  http://localhost:${PORT}                               ║
║                                                               ║
║  To expose with Cloudflare Tunnel:                            ║
║  cloudflared tunnel --url http://localhost:${PORT}              ║
╚═══════════════════════════════════════════════════════════════╝
`);
  info('Server started successfully');
  debug('Active sessions: 0');
});
