const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const WebSocket = require('ws');
const { createServer } = require('../server');

async function main() {
  if (process.platform !== 'win32') { console.log('Real PowerShell check requires Windows.'); return; }
  const key = randomBytes(32).toString('base64url');
  const server = createServer({ accessKey: key });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let socket;
  try {
    const response = await fetch(`${origin}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ key })
    });
    assert.equal(response.status, 200);
    const { token } = await response.json();
    assert.ok(token);
    socket = new WebSocket(`${origin.replace('http:', 'ws:')}/terminal`, { origin });
    let output = '';
    let ready = false;
    socket.on('message', raw => {
      const event = JSON.parse(raw);
      if (event.type === 'ready') ready = true;
      if (event.type === 'output') output += event.data;
    });
    await once(socket, 'open');
    socket.send(JSON.stringify({ type: 'auth', token, cols: 90, rows: 26 }));
    async function until(predicate, description) {
      const deadline = Date.now() + 15000;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`Timeout: ${description}`);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    await until(() => ready, 'PTY ready');
    socket.send(JSON.stringify({ type: 'input', data: "$pocketValue = 19 * 23; Write-Output ('FIRST=' + $pocketValue)\r" }));
    await until(() => output.includes('FIRST=437'), 'PowerShell evaluates command');
    socket.send(JSON.stringify({ type: 'resize', cols: 60, rows: 20 }));
    socket.send(JSON.stringify({ type: 'input', data: "Write-Output ('SECOND=' + ($pocketValue + 1))\r" }));
    await until(() => output.includes('SECOND=438'), 'PowerShell keeps session state');
    const closed = once(socket, 'close');
    const logout = await fetch(`${origin}/api/logout`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, Origin: origin }
    });
    assert.ok(logout.ok);
    await Promise.race([closed, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Logout did not close PTY')), 5000); timer.unref();
    })]);
    console.log('PASS: real PowerShell, persistent state, resize and logout over authenticated WebSocket.');
  } finally {
    socket?.terminate();
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
