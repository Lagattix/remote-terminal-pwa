// Optional Windows end-to-end check. Starts a temporary real HTTPS tunnel,
// validates a harmless PowerShell calculation, then closes the launcher.
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const path = require('node:path');
const https = require('node:https');
const WebSocket = require('ws');

// Diagnostic-only DNS option: keeps the HTTPS hostname and certificate validation.
// It never changes Windows DNS, the app or the launcher configuration.
async function request(url, options = {}) {
  if (!options.lookup) return fetch(url, options);
  return new Promise((resolve, reject) => {
    const req = https.request(url, options, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        body += chunk;
        if (body.length > 65536) req.destroy(new Error('Unexpected oversized HTTP response'));
      });
      res.on('end', () => resolve({
        status: res.statusCode,
        ok: res.statusCode >= 200 && res.statusCode < 300,
        headers: { get: name => res.headers[name.toLowerCase()] },
        text: async () => body,
        json: async () => JSON.parse(body)
      }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(options.body);
  });
}

async function main() {
  const launcher = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.resolve(__dirname, '../Start-RemoteTerminal.ps1')], { cwd: path.resolve(__dirname, '..'), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let transcript = '', remoteUrl, key, closed = false, socket;
  const exited = new Promise(resolve => launcher.once('exit', code => { closed = true; resolve(code); }));
  launcher.stdout.on('data', data => {
    transcript += data.toString();
    remoteUrl = transcript.match(/Indirizzo del PC: (https:\/\/[a-z0-9-]+\.trycloudflare\.com)/)?.[1];
    key = transcript.match(/Chiave di accesso: ([A-Za-z0-9_-]+)/)?.[1];
  });
  launcher.stderr.on('data', () => {});
  const until = async (predicate, duration, name) => {
    const deadline = Date.now() + duration;
    while (!predicate()) {
      if (closed) throw new Error('Launcher stopped early. Inspect .local logs.');
      if (Date.now() > deadline) throw new Error(`Timeout: ${name}`);
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  };
  try {
    await until(() => remoteUrl && key, 90000, 'launcher readiness');
    let lookup;
    if (process.argv.includes('--secure-dns')) {
      let address;
      const deadline = Date.now() + 45000;
      while (!address && Date.now() < deadline) {
        const dns = await fetch(`https://cloudflare-dns.com/dns-query?name=${new URL(remoteUrl).hostname}&type=A`, { headers: { Accept: 'application/dns-json' }, signal: AbortSignal.timeout(10000) });
        address = (await dns.json()).Answer?.find(record => record.type === 1)?.data;
        if (!address) await new Promise(resolve => setTimeout(resolve, 1500));
      }
      assert.match(address || '', /^\d{1,3}(\.\d{1,3}){3}$/, 'Secure DNS returned an IPv4 address');
      lookup = (hostname, options, callback) => callback(null, options?.all ? [{ address, family: 4 }] : address, 4);
      console.log('DIAGNOSTIC: using secure DNS for this test only; HTTPS certificate checks remain enabled.');
    }
    let response, lastHealthError = 'no response';
    const headers = { 'Content-Type': 'application/json', Origin: 'https://lagattix.github.io' };
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      try {
        response = await request(`${remoteUrl}/api/health`, { lookup, headers: { Origin: headers.Origin }, signal: AbortSignal.timeout(6000) });
        if (response.ok) break;
        lastHealthError = `HTTP ${response.status}: ${(await response.text()).replace(/\s+/g, ' ').slice(0, 200)}`;
      } catch (error) { lastHealthError = `${error.message}; ${error.cause?.code || error.cause?.message || ''}`; }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    assert.ok(response?.ok, `HTTPS tunnel health: ${lastHealthError}`);
    response = await request(`${remoteUrl}/api/login`, { lookup, method: 'POST', headers, body: JSON.stringify({ key }), signal: AbortSignal.timeout(15000) });
    assert.equal(response.status, 200, 'Cross-origin login through HTTPS');
    assert.equal(response.headers.get('access-control-allow-origin'), headers.Origin);
    const { token } = await response.json();
    socket = new WebSocket(`${remoteUrl.replace('https:', 'wss:')}/terminal`, { lookup, origin: headers.Origin, handshakeTimeout: 15000 });
    let ready = false, output = '';
    socket.on('message', raw => { const msg = JSON.parse(raw); if (msg.type === 'ready') ready = true; if (msg.type === 'output') output += msg.data; });
    await once(socket, 'open');
    socket.send(JSON.stringify({ type: 'auth', token, cols: 80, rows: 24 }));
    await until(() => ready, 15000, 'remote PTY');
    socket.send(JSON.stringify({ type: 'input', data: "Write-Output ('REMOTE=' + (29 * 31))\r" }));
    await until(() => output.includes('REMOTE=899'), 15000, 'remote command');
    const logout = await request(`${remoteUrl}/api/logout`, { lookup, method: 'POST', headers: { Origin: headers.Origin, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
    assert.ok(logout.ok);
    console.log('PASS: Windows launcher, HTTPS tunnel, GitHub Pages CORS, authenticated WSS and real PowerShell.');
  } finally {
    socket?.terminate();
    launcher.stdin.write('\n');
    const result = await Promise.race([exited, new Promise(resolve => { const t = setTimeout(() => resolve('timeout'), 10000); t.unref(); })]);
    if (result === 'timeout') {
      const cleanup = spawn('taskkill.exe', ['/PID', String(launcher.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      await once(cleanup, 'exit');
      throw new Error('Launcher shutdown timed out; owned process tree stopped.');
    }
    assert.equal(result, 0, 'Launcher exits cleanly');
    console.log('PASS: temporary tunnel and server stopped.');
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
