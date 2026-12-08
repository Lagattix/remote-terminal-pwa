'use strict';
const $ = selector => document.querySelector(selector);
const endpointInput = $('#endpoint');
const keyInput = $('#access-key');
let token = null;
let endpoint = null;
let socket = null;
let terminal = null;
let fitAddon = null;
let connected = false;
let connecting = false;
let installPrompt = null;
let resizeObserver = null;
let handshakeTimeout = null;

// Clear credentials saved by the old prototype. New credentials stay in memory.
try { localStorage.removeItem('remote-terminal-token'); } catch {}
try { endpointInput.value = localStorage.getItem('pocket-terminal-endpoint') || ''; } catch {}
if (!endpointInput.value && !location.hostname.endsWith('.github.io')) endpointInput.value = location.origin;

function showMessage(message) { $('#connect-message').textContent = message; $('#connect-message').hidden = !message; }
function setStatus(text, className = '') { $('#connection-state').textContent = text; $('#connection-state').className = `connection-state ${className}`; }
function refreshNetworkState() {
  if (!navigator.onLine) { setStatus('Offline', 'offline'); if (!connected) showMessage('Sei offline. Riconnettiti a Internet per aprire il terminale.'); }
  else if (!connected && !connecting) setStatus('Disconnesso');
  $('#connect-button').disabled = connecting || !navigator.onLine;
}
function validateEndpoint(value) {
  const url = new URL(value.trim());
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local && location.protocol === 'http:')) throw new Error('Usa un indirizzo HTTPS. HTTP è consentito solo sullo stesso PC in localhost.');
  if (url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname)) throw new Error('Inserisci solo l’indirizzo del servizio, senza percorso, credenziali o parametri.');
  return url.origin;
}
async function revokeSession(previousEndpoint, previousToken) {
  if (!previousEndpoint || !previousToken) return;
  try { await fetch(`${previousEndpoint}/api/logout`, { method: 'POST', headers: { Authorization: `Bearer ${previousToken}` }, mode: 'cors', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(6000) }); } catch {}
}
function leaveSession(message = '', revoke = true) {
  const previousEndpoint = endpoint, previousToken = token;
  token = null; connected = false; connecting = false;
  clearTimeout(handshakeTimeout);
  if (socket) { const previous = socket; socket = null; previous.onclose = null; previous.onerror = null; previous.onmessage = null; previous.close(); }
  if (resizeObserver) { resizeObserver.disconnect(); resizeObserver = null; }
  if (terminal) { terminal.dispose(); terminal = null; fitAddon = null; }
  $('#terminal').replaceChildren();
  document.body.classList.remove('in-session');
  $('#terminal-view').hidden = true; $('#connect-view').hidden = false;
  $('#connect-button').textContent = 'Apri terminale';
  keyInput.value = ''; showMessage(message); refreshNetworkState();
  if (revoke) void revokeSession(previousEndpoint, previousToken);
}
function sendInput(data) { if (connected && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'input', data })); }
function fitTerminal() {
  if (!terminal || !fitAddon || $('#terminal-view').hidden) return;
  try { fitAddon.fit(); } catch { return; }
  if (connected && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'resize', cols: terminal.cols, rows: terminal.rows }));
}
function openSocket() {
  if (typeof Terminal !== 'function' || typeof window.FitAddon?.FitAddon !== 'function') throw new Error('Componenti del terminale non disponibili. Ricarica la pagina mentre sei online.');
  terminal = new Terminal({ cursorBlink: true, fontFamily: '"Cascadia Mono", "SFMono-Regular", Consolas, monospace', fontSize: matchMedia('(max-width: 760px)').matches ? 13 : 14, scrollback: 3000, convertEol: false, allowProposedApi: false, theme: { background: '#08110d', foreground: '#e5f0e7', cursor: '#a4f3bc', selectionBackground: '#386448', black: '#112218', red: '#f58980', green: '#a4f3bc', yellow: '#efd49a', blue: '#8bb8ef', magenta: '#d2a9eb', cyan: '#85d8d0', white: '#e5f0e7', brightBlack: '#668270', brightRed: '#ffb2a7', brightGreen: '#c4fbd2', brightYellow: '#ffe2ac', brightBlue: '#b5d4ff', brightMagenta: '#e4c4fa', brightCyan: '#b2efe7', brightWhite: '#ffffff' } });
  fitAddon = new FitAddon.FitAddon(); terminal.loadAddon(fitAddon);
  $('#connect-view').hidden = true; $('#terminal-view').hidden = false; document.body.classList.add('in-session');
  $('#terminal-message').hidden = true;
  terminal.open($('#terminal')); fitTerminal();
  terminal.onData(sendInput);
  resizeObserver = new ResizeObserver(fitTerminal); resizeObserver.observe($('#terminal'));
  const wsURL = new URL('/terminal', endpoint); wsURL.protocol = wsURL.protocol === 'https:' ? 'wss:' : 'ws:';
  socket = new WebSocket(wsURL);
  socket.onopen = () => socket.send(JSON.stringify({ type: 'auth', token, cols: terminal.cols, rows: terminal.rows }));
  handshakeTimeout = setTimeout(() => leaveSession('Il PC non risponde. Controlla che il servizio e il collegamento remoto siano attivi.'), 15000);
  socket.onmessage = event => {
    let message; try { message = JSON.parse(event.data); } catch { return; }
    if (message.type === 'ready') {
      clearTimeout(handshakeTimeout); connected = true; connecting = false;
      setStatus('Connesso', 'connected');
      $('#host-name').textContent = message.hostname || 'Il tuo PC'; $('#shell-name').textContent = message.shell || 'PowerShell';
      fitTerminal(); terminal.focus();
    } else if (message.type === 'output' && typeof message.data === 'string') terminal?.write(message.data);
    else if (message.type === 'exit') leaveSession(`Sessione terminata dal PC (codice ${message.code ?? 0}). Puoi aprirne una nuova.`);
    else if (message.type === 'error') leaveSession(message.message || 'Impossibile aprire la sessione.');
  };
  socket.onerror = () => leaveSession('Connessione non riuscita. Controlla l’indirizzo del PC e che il tunnel supporti WebSocket.');
  socket.onclose = () => leaveSession('Connessione interrotta. Inserisci di nuovo la chiave per aprire una nuova sessione.');
}
$('#connect-form').addEventListener('submit', async event => {
  event.preventDefault(); if (connecting || connected || !navigator.onLine) return;
  showMessage('');
  try {
    endpoint = validateEndpoint(endpointInput.value);
    if (keyInput.value.trim().length < 32) throw new Error('La chiave deve contenere almeno 32 caratteri. Usa quella mostrata dal servizio sul PC.');
    connecting = true; $('#connect-button').disabled = true; $('#connect-button').textContent = 'Connessione in corso…'; setStatus('Connessione…');
    const response = await fetch(`${endpoint}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: keyInput.value.trim() }), mode: 'cors', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(15000) });
    keyInput.value = '';
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Accesso non riuscito.');
    if (typeof result.token !== 'string') throw new Error('Il servizio ha restituito una risposta non valida.');
    token = result.token; try { localStorage.setItem('pocket-terminal-endpoint', endpoint); } catch {}
    openSocket();
  } catch (error) {
    const message = error.name === 'TimeoutError' ? 'Il PC non risponde. Verifica che il servizio sia avviato.' : error instanceof TypeError ? 'Servizio non raggiungibile. Verifica indirizzo, connessione e autorizzazione di questo sito sul PC.' : error.message;
    leaveSession(message);
  }
});
$('#show-key').addEventListener('click', () => { const show = keyInput.type === 'password'; keyInput.type = show ? 'text' : 'password'; $('#show-key').textContent = show ? 'Nascondi' : 'Mostra'; $('#show-key').setAttribute('aria-pressed', String(show)); $('#show-key').setAttribute('aria-label', show ? 'Nascondi chiave' : 'Mostra chiave'); });
$('#disconnect-button').addEventListener('click', () => leaveSession('Sessione chiusa.'));
const shortcuts = { escape: '\x1b', tab: '\t', interrupt: '\x03', up: '\x1b[A', down: '\x1b[B', left: '\x1b[D', right: '\x1b[C', enter: '\r' };
document.querySelectorAll('[data-key]').forEach(button => { button.addEventListener('pointerdown', event => event.preventDefault()); button.addEventListener('click', () => { sendInput(shortcuts[button.dataset.key]); terminal?.focus(); }); });
$('#clear-button').addEventListener('click', () => { terminal?.clear(); terminal?.focus(); });
$('#paste-button').addEventListener('click', async () => {
  try {
    if (!navigator.clipboard?.readText) throw new Error('Usa il comando Incolla della tastiera del telefono.');
    const text = await navigator.clipboard.readText();
    if (text.length > 16000) throw new Error('Il testo da incollare è troppo lungo (massimo 16.000 caratteri).');
    terminal?.paste(text); terminal?.focus(); $('#terminal-message').hidden = true;
  } catch (error) { $('#terminal-message').textContent = error.name === 'NotAllowedError' ? 'Accesso agli appunti negato. Usa Incolla dalla tastiera del telefono.' : error.message; $('#terminal-message').hidden = false; }
});
window.addEventListener('online', () => { if (!connected && !connecting) showMessage(''); refreshNetworkState(); });
window.addEventListener('offline', () => { if (socket) leaveSession('Sei offline. La sessione è stata chiusa.'); refreshNetworkState(); });
window.visualViewport?.addEventListener('resize', fitTerminal);
window.addEventListener('pagehide', () => { socket?.close(); token = null; });
window.addEventListener('pageshow', event => { if (event.persisted) leaveSession('Riapri la connessione per continuare.'); });
window.addEventListener('beforeinstallprompt', event => { event.preventDefault(); installPrompt = event; $('#install-button').hidden = false; });
$('#install-button').addEventListener('click', async () => { if (!installPrompt) return; await installPrompt.prompt(); await installPrompt.userChoice; installPrompt = null; $('#install-button').hidden = true; });
window.addEventListener('appinstalled', () => { $('#install-panel').hidden = true; });
if (matchMedia('(display-mode: standalone)').matches || navigator.standalone) $('#install-panel').hidden = true;
else if (/iphone|ipad|ipod/i.test(navigator.userAgent)) $('#install-help').textContent = 'In Safari: tocca Condividi, poi “Aggiungi alla schermata Home”.';
if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => { $('#install-help').textContent = 'Installazione non disponibile. Puoi usare il terminale da questa pagina.'; });
refreshNetworkState();
