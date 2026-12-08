'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { WebSocket } = require('ws');
const { createServer } = require('../server');

async function fixture(t, options = {}) {
  const key = randomBytes(32).toString('base64url');
  const terminals = [];
  const server = createServer({ accessKey: key, ptyFactory: (shell, args, settings) => {
    let killed;
    const whenKilled = new Promise(resolve => { killed = resolve; });
    const terminal = {
      shell, args, settings, writes: [], sizes: [], killed: false, whenKilled,
      write(data) { this.writes.push(data); this.emitData(`echo:${data}`); },
      resize(cols, rows) { this.sizes.push([cols, rows]); },
      kill() { this.killed = true; killed(); },
      onData(callback) { this.emitData = callback; return { dispose() {} }; },
      onExit(callback) { this.emitExit = callback; return { dispose() {} }; },
    };
    terminals.push(terminal);
    return terminal;
  }, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise(resolve => server.close(resolve)));
  const request = (route, body, extraHeaders = {}) => fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, ...extraHeaders }, body: JSON.stringify(body) });
  const login = async (origin = base) => {
    const response = await request('/api/login', { key }, { Origin: origin });
    assert.equal(response.status, 200);
    return (await response.json()).token;
  };
  const connect = async (origin = base) => {
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/terminal', { origin });
    ws.messages = [];
    ws.on('message', data => ws.messages.push(JSON.parse(data.toString())));
    ws.on('error', () => {});
    await once(ws, 'open');
    t.after(() => ws.terminate());
    return ws;
  };
  return { server, base, key, terminals, request, login, connect };
}
function nextMessage(ws, send) {
  const promise = once(ws, 'message').then(([data]) => JSON.parse(data.toString()));
  send?.();
  return promise;
}

test('invalid keys, malformed bodies and origins cannot authenticate', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/api/login', { key: 'short' })).status, 401);
  assert.equal((await f.request('/api/login', { key: f.key }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await f.request('/api/login', null)).status, 400);
  assert.equal((await f.request('/api/login', { key: 'a'.repeat(5000) })).status, 413);
  assert.equal((await f.request('/api/logout', {}, { Authorization: 'Bearer x' })).status, 401);
  assert.equal((await fetch(f.base + '/api/health')).status, 200);
  assert.equal(f.terminals.length, 0);
});

test('failed login rate limit blocks even a later correct key', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 5; i++) assert.equal((await f.request('/api/login', { key: 'invalid' })).status, 401);
  const response = await f.request('/api/login', { key: f.key });
  assert.equal(response.status, 429);
  assert.ok(Number(response.headers.get('retry-after')) > 0);
});

test('Pages origin preflight is exact and tokens are origin-bound', async t => {
  const pages = 'https://lagattix.github.io';
  const f = await fixture(t, { allowedOrigins: [pages] });
  const response = await fetch(f.base + '/api/login', { method: 'OPTIONS', headers: { Origin: pages, 'Access-Control-Request-Method': 'POST' } });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-origin'), pages);
  assert.equal((await f.request('/api/login', { key: f.key }, { Origin: pages + '.evil.example' })).status, 403);
  const token = await f.login(pages);
  const ws = await f.connect();
  const closed = once(ws, 'close');
  ws.send(JSON.stringify({ type: 'auth', token }));
  assert.equal((await closed)[0], 4001);
  assert.equal(f.terminals.length, 0);
});

test('auth must be the first message; malformed tokens cannot crash the server', async t => {
  const f = await fixture(t);
  for (const frame of [{ type: 'input', data: 'whoami\r' }, { type: 'auth', token: 'a.x' }]) {
    const ws = await f.connect();
    const closed = once(ws, 'close');
    ws.send(JSON.stringify(frame));
    assert.equal((await closed)[0], 4001);
  }
  assert.equal(f.terminals.length, 0);
  assert.equal((await fetch(f.base + '/api/health')).status, 200);
});

test('interactive PTY streams, resizes and is killed immediately on logout', async t => {
  const oldKey = process.env.REMOTE_TERMINAL_KEY;
  process.env.REMOTE_TERMINAL_KEY = 'must-not-be-inherited';
  t.after(() => { if (oldKey === undefined) delete process.env.REMOTE_TERMINAL_KEY; else process.env.REMOTE_TERMINAL_KEY = oldKey; });
  const f = await fixture(t), token = await f.login(), ws = await f.connect();
  const ready = await nextMessage(ws, () => ws.send(JSON.stringify({ type: 'auth', token, cols: 100, rows: 35 })));
  assert.equal(ready.type, 'ready');
  assert.equal(f.terminals.length, 1);
  assert.equal(f.terminals[0].settings.env.REMOTE_TERMINAL_KEY, undefined);
  const output = await nextMessage(ws, () => ws.send(JSON.stringify({ type: 'input', data: 'Get-Location\r' })));
  assert.deepEqual(output, { type: 'output', data: 'echo:Get-Location\r' });
  ws.send(JSON.stringify({ type: 'resize', cols: 9999, rows: -10 }));
  await nextMessage(ws, () => ws.send(JSON.stringify({ type: 'input', data: '\u0003' })));
  assert.deepEqual(f.terminals[0].sizes, [[300, 5]]);
  const closed = once(ws, 'close');
  const response = await f.request('/api/logout', {}, { Authorization: `Bearer ${token}` });
  assert.equal(response.status, 200);
  assert.equal(f.terminals[0].killed, true);
  assert.equal((await closed)[0], 4001);
  assert.equal((await f.request('/api/logout', {}, { Authorization: `Bearer ${token}` })).status, 401);
});

test('disconnect and expiry both terminate the shell', async t => {
  const f = await fixture(t, { sessionTtlMs: 200 });
  const token = await f.login(), ws = await f.connect();
  await nextMessage(ws, () => ws.send(JSON.stringify({ type: 'auth', token })));
  const closed = once(ws, 'close');
  assert.equal((await closed)[0], 4001);
  assert.equal(f.terminals[0].killed, true);
  const token2 = await f.login(), ws2 = await f.connect();
  await nextMessage(ws2, () => ws2.send(JSON.stringify({ type: 'auth', token: token2 })));
  const closed2 = once(ws2, 'close');
  ws2.close();
  await closed2;
  await f.terminals[1].whenKilled;
  assert.equal(f.terminals[1].killed, true);
});

test('unauthenticated sockets expire without creating a shell', async t => {
  const f = await fixture(t, { authTimeoutMs: 30 }), ws = await f.connect();
  assert.equal((await once(ws, 'close'))[0], 4001);
  assert.equal(f.terminals.length, 0);
});

test('static paths cannot expose local secrets or server code', async t => {
  const f = await fixture(t);
  for (const route of ['/server.js', '/.local/access-key', '/%2e%2e%2fserver.js', '/%2e%2e%5cserver.js']) {
    assert.equal((await fetch(f.base + route)).status, 404, route);
  }
  assert.match((await fetch(f.base + '/manifest.webmanifest')).headers.get('content-type'), /application\/manifest\+json/);
  assert.equal((await fetch(f.base + '/sw.js')).headers.get('cache-control'), 'no-store');
});
