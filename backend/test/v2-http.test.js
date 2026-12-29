const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { Level } = require('level');

// A complete-looking index alone does not establish that the database belongs
// to the configured seed policy. The legacy offline process has its own test.
test('pilot HTTP refuses unvalidated state even when a complete index exists', { timeout: 15000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tbs-http-'));
  const dbPath = path.join(dir, 'window-v2');
  const db = new Level(dbPath, { valueEncoding: 'json' });
  await db.put('wallet_hop_index', { version: 1, complete: true, indexed: 1, cursor: null });
  await db.close();
  fs.writeFileSync(path.join(dbPath, 'TBS-V2'), 'window-v2\n');
  const listener = http.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const child = spawn(process.execPath, [path.resolve(__dirname, '../src/index.js')], {
    cwd: dir, stdio: 'ignore', env: { PATH: process.env.PATH, NODE_ENV: 'test',
      PORT: String(port), BITCOIN_RPC_USER: 'offline', BITCOIN_RPC_PASS: 'offline',
      BITCOIN_RPC_HOST: '127.0.0.1', BITCOIN_RPC_PORT: '1', BITCOIN_RPC_TIMEOUT: '100',
      SYNC_ENGINE: 'window-v2', DB_PATH: path.join(dir, 'legacy'), TBS_V2_PATH: dbPath },
  });
  const done = new Promise(resolve => child.once('exit', resolve));
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    await done; clearTimeout(timer);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const get = route => fetch(`http://127.0.0.1:${port}/api/${route}`, { signal: AbortSignal.timeout(1000) });
  let status;
  for (let i = 0; i < 80; i++) {
    assert.equal(child.exitCode, null);
    try { status = await (await get('sync-status')).json(); } catch { /* not listening */ }
    if (status?.phase === 'failed') break;
    await delay(50);
  }
  assert.equal(status?.phase, 'failed');
  assert.equal((await get('health')).status, 200);
  assert.equal((await get('readiness')).status, 503);
  const codes = [];
  for (const route of ['wallets', 'wallets?sort=hops-asc', 'check/1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa']) {
    codes.push((await get(route)).status);
  }
  assert.deepEqual({ codes, ready: status.walletIndex.ready }, { codes: [503, 503, 503], ready: false });
  assert.ok(!fs.existsSync(path.join(dir, 'legacy')));
});
