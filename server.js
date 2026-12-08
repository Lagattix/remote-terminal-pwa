#!/usr/bin/env node
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { WebSocketServer, WebSocket } = require('ws');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const MAX_BODY = 4096;
const MAX_FRAME = 65536;
const MAX_BUFFER = 1024 * 1024;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

function loadAccessKey() {
  if (process.env.REMOTE_TERMINAL_KEY) {
    if (process.env.REMOTE_TERMINAL_KEY.length < 32) throw new Error('REMOTE_TERMINAL_KEY deve contenere almeno 32 caratteri.');
    return process.env.REMOTE_TERMINAL_KEY;
  }
  const dir = path.join(ROOT, '.local');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // chmod cannot constrain inherited Windows ACLs.
  if (process.platform === 'win32') {
    const account = execFileSync('whoami.exe', [], { encoding: 'utf8', windowsHide: true }).trim();
    execFileSync('icacls.exe', [dir, '/inheritance:r', '/grant:r', `${account}:(OI)(CI)F`], { windowsHide: true, stdio: 'pipe' });
  }
  const file = path.join(dir, 'access-key');
  try { fs.writeFileSync(file, crypto.randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const key = fs.readFileSync(file, 'utf8').trim();
  if (key.length < 32) throw new Error('Chiave locale non valida: rimuovi .local/access-key e riavvia.');
  return key;
}

function equalSecret(actual, expected) {
  if (typeof actual !== 'string' || actual.length > MAX_BODY) return false;
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readJSON(req) {
  return new Promise((resolve, reject) => {
    let size = 0, rejected = false;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) {
        if (!rejected) { rejected = true; reject(Object.assign(new Error('Richiesta troppo grande.'), { status: 413 })); }
        return;
      }
      if (!rejected) chunks.push(chunk);
    });
    req.on('end', () => {
      if (rejected) return;
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || Array.isArray(body) || typeof body !== 'object') throw new Error();
        resolve(body);
      } catch { reject(Object.assign(new Error('Richiesta JSON non valida.'), { status: 400 })); }
    });
    req.on('error', reject);
    req.on('aborted', () => reject(new Error('Richiesta annullata.')));
  });
}

function createServer(options = {}) {
  const accessKey = options.accessKey || loadAccessKey();
  if (accessKey.length < 32) throw new Error('Chiave di accesso troppo corta.');
  const ttl = options.sessionTtlMs || 8 * 60 * 60 * 1000;
  const authTimeout = options.authTimeoutMs || 5000;
  const allowedOrigins = new Set(options.allowedOrigins || (process.env.REMOTE_TERMINAL_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean));
  const sessions = new Map(), attempts = new Map();
  const hostname = os.hostname();
  let stopping = false;
  const ptyFactory = options.ptyFactory || ((...args) => require('node-pty').spawn(...args));

  function originAllowed(req) {
    const origin = req.headers.origin;
    if (!origin) return true; // CLI clients still require the same access key.
    if (allowedOrigins.has(origin)) return true;
    let parsed;
    try { parsed = new URL(origin); } catch { return false; }
    if (parsed.origin !== origin || parsed.username || parsed.password) return false;
    // A Host header alone is not trusted: reject DNS rebinding to localhost.
    const direct = (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]') && parsed.protocol === 'http:' && parsed.host === req.headers.host;
    if (direct) return true;
    if (!LOOPBACK.has(req.socket.remoteAddress)) return false;
    // cloudflared is a local reverse proxy and sends X-Forwarded-Proto.
    // Browsers cannot add these headers without an allowed preflight.
    const proto = req.headers['x-forwarded-proto'];
    const forwardedHost = req.headers['x-forwarded-host'] || req.headers.host;
    return proto === 'https' && origin === `https://${forwardedHost}`;
  }

  function headers(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Origin');
    if (req.headers.origin && originAllowed(req)) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
  }
  function json(res, code, body) {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }
  function getSession(token, origin) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const session = sessions.get(token);
    if (!session || session.exp <= Date.now() || session.origin !== (origin || '')) return null;
    return session;
  }
  function revoke(token) {
    const session = sessions.get(token);
    if (!session) return;
    for (const ws of [...session.sockets]) { ws.terminalCleanup?.(); ws.close(4001, 'Sessione scaduta'); }
    sessions.delete(token);
  }
  function attempt(req) {
    // A local tunnel shares a strict limiter. Never trust arbitrary forwarded IPs.
    const ip = req.socket.remoteAddress || 'unknown', now = Date.now();
    let entry = attempts.get(ip);
    if (!entry || entry.until <= now) { entry = { count: 0, until: now + 10 * 60_000 }; attempts.set(ip, entry); }
    return entry;
  }
  function serveStatic(req, res, pathname) {
    const vendors = {
      '/vendor/xterm.js': path.join(ROOT, 'node_modules/@xterm/xterm/lib/xterm.js'),
      '/vendor/xterm.css': path.join(ROOT, 'node_modules/@xterm/xterm/css/xterm.css'),
      '/vendor/addon-fit.js': path.join(ROOT, 'node_modules/@xterm/addon-fit/lib/addon-fit.js'),
    };
    let decoded;
    try { decoded = decodeURIComponent(pathname); } catch { return json(res, 400, { error: 'Percorso non valido.' }); }
    if (decoded.includes('\0') || decoded.includes('\\')) return json(res, 404, { error: 'File non trovato.' });
    const file = vendors[decoded] || path.resolve(PUBLIC_DIR, `.${decoded === '/' ? '/index.html' : decoded}`);
    if (!vendors[decoded] && !file.startsWith(`${PUBLIC_DIR}${path.sep}`)) return json(res, 404, { error: 'File non trovato.' });
    try {
      if (!fs.statSync(file).isFile()) return json(res, 404, { error: 'File non trovato.' });
      res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self' https: wss: http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; base-uri 'self'; frame-ancestors 'none'; form-action 'self'");
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
    } catch { json(res, 404, { error: 'File non trovato.' }); }
  }

  const server = http.createServer(async (req, res) => {
    headers(req, res);
    if (stopping) return json(res, 503, { error: 'Server in arresto.' });
    let pathname;
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { return json(res, 400, { error: 'URL non valido.' }); }
    if (!originAllowed(req)) return json(res, 403, { error: 'Origine non autorizzata.' });
    if (req.method === 'OPTIONS' && pathname.startsWith('/api/')) {
      res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Max-Age': '600' });
      return res.end();
    }
    if (req.method === 'GET' && pathname === '/api/health') return json(res, 200, { ok: true });
    if (req.method === 'POST' && pathname === '/api/login') {
      const entry = attempt(req);
      if (entry.count >= 5) { res.setHeader('Retry-After', String(Math.ceil((entry.until - Date.now()) / 1000))); return json(res, 429, { error: 'Troppi tentativi. Riprova tra 10 minuti.' }); }
      entry.count++;
      try {
        if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return json(res, 415, { error: 'Usa application/json.' });
        const body = await readJSON(req);
        if (!equalSecret(body.key, accessKey)) return json(res, 401, { error: 'Chiave di accesso non valida.' });
        if (sessions.size >= 32) return json(res, 429, { error: 'Troppe sessioni attive. Riavvia il server per revocarle.' });
        entry.count = 0;
        const token = crypto.randomBytes(32).toString('base64url');
        sessions.set(token, { exp: Date.now() + ttl, origin: req.headers.origin || '', sockets: new Set() });
        return json(res, 200, { token, expiresIn: ttl, hostname });
      } catch (error) { return json(res, error.status || 400, { error: error.status ? error.message : 'Richiesta non valida.' }); }
    }
    if (req.method === 'POST' && pathname === '/api/logout') {
      const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!getSession(token, req.headers.origin)) return json(res, 401, { error: 'Sessione scaduta o non valida.' });
      revoke(token);
      return json(res, 200, { ok: true });
    }
    if (pathname.startsWith('/api/')) return json(res, 404, { error: 'API non trovata.' });
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, pathname);
    return json(res, 405, { error: 'Metodo non consentito.' });
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5000;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    if (stopping || req.url !== '/terminal' || !req.headers.origin || !originAllowed(req) || wss.clients.size >= 8) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  });
  wss.on('connection', (ws, req) => {
    let terminal, session, expiryTimer, disposed = false;
    let inputWindow = Date.now(), inputBytes = 0, messageCount = 0;
    let dataSubscription, exitSubscription;
    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      clearTimeout(authTimer); clearTimeout(expiryTimer);
      session?.sockets.delete(ws);
      dataSubscription?.dispose(); exitSubscription?.dispose();
      if (terminal) { try { terminal.kill(); } catch { /* process may have already exited */ } }
    };
    ws.terminalCleanup = cleanup;
    ws.alive = true;
    ws.on('pong', () => { ws.alive = true; });
    const authTimer = setTimeout(() => { cleanup(); ws.close(4001, 'Autenticazione richiesta'); }, authTimeout);
    function send(body) {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount > MAX_BUFFER) { ws.close(4008, 'Connessione troppo lenta'); cleanup(); return; }
      ws.send(JSON.stringify(body));
    }
    function fail(message, code = 4002) { send({ type: 'error', message }); cleanup(); ws.close(code, message.slice(0, 100)); }
    ws.on('error', cleanup);
    ws.on('close', cleanup);
    ws.on('message', (raw, isBinary) => {
      if (disposed) return;
      if (Date.now() - inputWindow >= 1000) { inputWindow = Date.now(); inputBytes = 0; messageCount = 0; }
      inputBytes += raw.length;
      if (++messageCount > 300 || inputBytes > 262144) return fail('Troppi dati inviati al terminale.', 4008);
      let msg;
      try { if (isBinary) throw new Error(); msg = JSON.parse(raw.toString()); if (!msg || Array.isArray(msg) || typeof msg !== 'object') throw new Error(); }
      catch { return fail('Messaggio non valido.'); }
      if (!session) {
        if (msg.type !== 'auth' || !(session = getSession(msg.token, req.headers.origin))) return fail('Sessione scaduta o non valida.', 4001);
        if (session.sockets.size >= 2) return fail('Sono già aperti due terminali per questa sessione.');
        clearTimeout(authTimer);
        session.sockets.add(ws);
        expiryTimer = setTimeout(() => { cleanup(); ws.close(4001, 'Sessione scaduta'); }, Math.max(1, session.exp - Date.now()));
        const windows = process.platform === 'win32';
        const shell = windows ? 'powershell.exe' : (process.env.SHELL || '/bin/bash');
        const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^REMOTE_TERMINAL_/i.test(name)));
        try {
          terminal = ptyFactory(shell, windows ? ['-NoLogo', '-NoProfile'] : ['--login'], { name: 'xterm-256color', cols: clamp(msg.cols, 80, 20, 300), rows: clamp(msg.rows, 24, 5, 120), cwd: options.cwd || os.homedir(), env });
          dataSubscription = terminal.onData(data => send({ type: 'output', data }));
          exitSubscription = terminal.onExit(({ exitCode }) => { send({ type: 'exit', code: exitCode }); terminal = null; cleanup(); ws.close(1000, 'Terminale terminato'); });
          send({ type: 'ready', hostname, shell: path.basename(shell) });
        } catch { return fail('Impossibile avviare il terminale sul PC.', 1011); }
        return;
      }
      try {
        if (msg.type === 'input' && typeof msg.data === 'string' && msg.data.length <= 32768) terminal.write(msg.data);
        else if (msg.type === 'resize') terminal.resize(clamp(msg.cols, 80, 20, 300), clamp(msg.rows, 24, 5, 120));
        else return fail('Comando del protocollo non valido.');
      } catch { fail('Il terminale non è più disponibile.', 1011); }
    });
  });
  const maintenance = setInterval(() => {
    const now = Date.now();
    for (const [token, session] of sessions) if (session.exp <= now) revoke(token);
    for (const [ip, entry] of attempts) if (entry.until <= now) attempts.delete(ip);
    for (const ws of wss.clients) {
      if (!ws.alive) { ws.terminalCleanup?.(); ws.terminate(); continue; }
      ws.alive = false;
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }
  }, 30_000);
  maintenance.unref();
  server.on('close', () => clearInterval(maintenance));
  const close = server.close.bind(server);
  server.close = callback => {
    stopping = true;
    clearInterval(maintenance);
    for (const ws of wss.clients) { ws.terminalCleanup?.(); ws.terminate(); }
    wss.close();
    server.closeIdleConnections();
    return close(callback);
  };
  return server;
}

function clamp(value, fallback, min, max) { return Number.isInteger(value) ? Math.min(max, Math.max(min, value)) : fallback; }

if (require.main === module) {
  try {
    const server = createServer();
    const port = Number(process.env.REMOTE_TERMINAL_PORT || 8787);
    const host = process.env.REMOTE_TERMINAL_BIND || '127.0.0.1';
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Porta non valida.');
    server.on('error', error => { console.error(`Avvio non riuscito: ${error.message}`); process.exitCode = 1; });
    server.listen(port, host, () => {
      console.log(`Terminale remoto: http://${host}:${port}`);
      console.log(process.env.REMOTE_TERMINAL_KEY ? 'Chiave: impostata tramite REMOTE_TERMINAL_KEY.' : `Chiave privata: ${path.join(ROOT, '.local', 'access-key')}`);
      console.log('Chiudi con Ctrl+C. La chiusura del collegamento termina il terminale remoto.');
    });
    const stop = () => server.close(() => process.exit(0));
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}

module.exports = { createServer, loadAccessKey };
