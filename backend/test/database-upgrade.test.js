const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { Level } = require('level');
const store = require('../src/services/dbService');
const { WalletIndexService } = require('../src/services/walletIndexService');
const { checkAddressConnection } = require('../src/services/bitcoinService');

// v1.1.0 wrote tainted:<address> and tainted_out:<txid>:<vout>.
// A checkpoint could be missing (interrupted first scan) or unversioned.
for (const [label, progress, key] of [
  ['tagged v1.1.0', { lastBlock: 12, transactions: {}, lastUpdated: 1 }, 'tainted:A'],
  ['partial v1.1.0', undefined, 'tainted_out:abc:0'],
  ['partial address history', undefined, 'tainted:A'],
  ['schema 3', { schemaVersion: 3, lastBlock: 12 }, 'a:A'],
]) {
  test(`refuse ${label} before serving a false negative or writing new records`, async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tbs-upgrade-'));
    const original = store.dbPath;
    t.after(async () => {
      await store.close(); store.dbPath = original;
      await rm(dir, { recursive: true, force: true });
    });
    const db = new Level(dir, { valueEncoding: 'json' });
    await db.put(key, { degree: 2 });
    if (progress) await db.put('scan_progress', progress);
    const before = await db.iterator().all();
    await db.close();
    store.dbPath = dir;
    const index = new WalletIndexService({ dbService: store });
    const attempts = await Promise.allSettled([index.restoreCompleted(), checkAddressConnection('A')]);
    for (const result of attempts) {
      assert.equal(result.status, 'rejected');
      assert.match(result.reason.message, /incompatible database schema.*empty DB_PATH/i);
      assert.doesNotMatch(result.reason.message, /wipe|delete/i);
    }
    assert.equal(index.isReady(), false);
    assert.equal(store.db, null);
    await db.open();
    try { assert.deepEqual(await db.iterator().all(), before); } finally { await db.close(); }
  });
}

test('current schema 4 reopens and serves an existing wallet without rebuilding the index', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tbs-current-'));
  const original = store.dbPath;
  t.after(async () => {
    await store.close(); store.dbPath = original;
    await rm(dir, { recursive: true, force: true });
  });
  const db = new Level(dir, { valueEncoding: 'json' });
  await db.batch([
    { type: 'put', key: 'scan_progress', value: { schemaVersion: 4, lastBlock: 12, taintedWallets: 1 } },
    { type: 'put', key: 'a:A', value: { d: 2, o: 'seed', p: null } },
    { type: 'put', key: 'h:0000000000000002:A', value: 1 },
    { type: 'put', key: 'wallet_hop_index', value: { version: 1, complete: true, cursor: null, indexed: 1 } },
  ]);
  await db.close(); store.dbPath = dir;
  const index = new WalletIndexService({ dbService: store });
  assert.equal(await index.restoreCompleted(), true);
  assert.equal((await checkAddressConnection('A')).degree, 2);
});

test('refuse the nested v1.1.0 checkpoint directory before opening its parent', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tbs-nested-'));
  const original = store.dbPath;
  t.after(async () => {
    await store.close(); store.dbPath = original;
    await rm(dir, { recursive: true, force: true });
  });
  const db = new Level(path.join(dir, 'scan_progress'), { valueEncoding: 'json' });
  await db.put('scan_progress', { lastBlock: 12, transactions: {}, lastUpdated: 1 });
  await db.close(); store.dbPath = dir;
  await assert.rejects(store.init(), /incompatible database schema.*empty DB_PATH/i);
  assert.deepEqual(await require('node:fs/promises').readdir(dir), ['scan_progress']);
});

test('concurrent callers cannot bypass validation on an open native handle', async () => {
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let closes = 0;
  const db = { status: 'open', async close() { closes++; } };
  const service = new store.DatabaseService({
    ensureDirectory() {}, createDatabase: () => db,
    async validateStore() { entered.resolve(); await gate.promise; },
  });
  const first = service.init();
  await entered.promise;
  const second = service.init();
  gate.reject(new Error('invalid schema'));
  const attempts = await Promise.allSettled([first, second]);
  for (const result of attempts) assert.match(result.reason.message, /invalid schema/);
  assert.equal(closes, 1);
});
