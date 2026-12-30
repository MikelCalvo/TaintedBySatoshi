const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: tick } = require('node:timers/promises');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
process.env.BITCOIN_RPC_USER = process.env.BITCOIN_RPC_PASS = 'offline';
const { BackgroundSyncService } = require('../src/services/backgroundSyncService');
const { startWithRetry } = require('../src/services/startupRetry');
const logger = { info() {}, error() {} };

test('temporary realpath errors do not terminate module load or touch the pilot before validation', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tbs-path-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const child = spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs'), assert = require('node:assert/strict');
    const realpath = fs.realpathSync, target = process.env.TBS_V2_PATH;
    let offline = true;
    fs.realpathSync = Object.assign(function(p, ...args) {
      if (p === target && offline) throw Object.assign(new Error('down'), { code: 'EHOSTDOWN' });
      return realpath(p, ...args);
    }, { native: realpath.native });
    const store = require(${JSON.stringify(require.resolve('../src/services/dbService'))});
    (async () => {
      await assert.rejects(store.init(), { code: 'EHOSTDOWN' });
      assert.equal(fs.existsSync(target), false);
      offline = false;
      const db = await store.init(); assert.equal(db.status, 'open');
      assert.equal(fs.readFileSync(target+'/TBS-V2', 'utf8'), 'window-v2\\n');
      await store.close();
    })().catch(e => { console.error(e); process.exitCode = 1; });
  `], { encoding: 'utf8', cwd: dir, timeout: 5000,
    env: { DB_PATH: path.join(dir, 'legacy'), SYNC_ENGINE: 'window-v2', TBS_V2_PATH: path.join(dir, 'window-v2') } });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(fs.existsSync(path.join(dir, 'legacy')), false);
});

test('Core warmup is retried on HTTP 500 and RPC error envelopes, not arbitrary 500s', async t => {
  const { BitcoinRPC } = require('../src/services/bitcoinRPC');
  const rpc = new BitcoinRPC();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  t.mock.method(require('axios'), 'post', async () => {
    calls++;
    const data = { error: { code: calls === 3 ? -1 : -28, message: 'not ready' } };
    if (calls === 2) return { data };
    throw Object.assign(new Error('HTTP 500'), { code: 'ERR_BAD_RESPONSE', response: { status: 500, data } });
  });
  const cancel = startWithRetry(() => rpc.initialize(), logger);
  await tick();
  for (const n of [2, 3, 3]) {
    t.mock.timers.tick(30000); await tick(); assert.equal(calls, n);
  }
  cancel();
});

for (const stage of ['boot', 'tip', 'window']) {
  test(`shutdown drains ${stage} before closing the database exactly once`, async () => {
    const { promise, resolve, reject } = Promise.withResolvers();
    const events = [];
    const sync = new BackgroundSyncService({ logger, satoshiAddresses: ['seed'],
      ensureInitialized: async () => events.push('late initialization'),
      dbService: { async init() { events.push('open'); return { get: async () => undefined }; },
        async close() { events.push('close'); } },
      bitcoinRPC: { initialize: () => promise, getBlockchainInfo: async () => stage === 'tip' ? promise : { blocks: 1 } },
    });
    sync.syncNewBlocks = async () => { events.push('window'); await promise; };
    sync.dbReady = stage !== 'boot';
    const running = stage === 'boot' ? sync.start() : sync.checkAndSync();
    await tick();
    const stopping = Promise.all([sync.stop(), sync.stop()]);
    await tick();
    const early = events.includes('close');
    if (stage === 'window') reject(new Error('failed block')); else resolve({ blocks: 1 });
    await Promise.all([running, stopping]);
    assert.equal(early, false);
    assert.deepEqual(events, stage === 'window' ? ['open', 'window', 'close'] : ['close']);
    assert.equal(sync.phase, 'stopped');
    assert.equal(sync.syncInterval, null);
  });
}
