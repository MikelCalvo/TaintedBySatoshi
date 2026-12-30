const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
process.env.BITCOIN_RPC_USER = process.env.BITCOIN_RPC_PASS = 'offline';
const { DatabaseService } = require('../src/services/dbService');
const { BackgroundSyncService } = require('../src/services/backgroundSyncService');
const { walletHopIndexKey: hop } = require('../src/services/walletIndexKeys');
const { processBlockTaint } = require('../src/services/taintEngine');
const logger = { info() {}, error() {}, warn() {} };
const pay = (txid, vin, ...outs) => ({ txid, hash: 'not-the-txid',
  vin: vin.length ? vin.map(([id, vout]) => ({ txid: id, vout, txinwitness: ['discard'] })) : [{ coinbase: '00' }],
  vout: outs.map((dest, n) => ({ n, value: 1, scriptPubKey: typeof dest === 'string'
    ? { address: dest, hex: '51' } : dest })) });
const block = (height, ...tx) => ({ height, hash: `b${height}`,
  previousblockhash: height ? `b${height - 1}` : undefined, nTx: tx.length, tx });
const chain = () => [
  block(0, pay('gen', [], 'seed', 'other'), pay('clean', [['outside', 0]], 'ordinary')),
  block(1, pay('paid', [['clean', 0], ['gen', 1], ['gen', 0]], 'A', { hex: '6a00' }, { hex: '51' }, 'A')),
  block(2, pay('self', [['paid', 0]], 'A'), pay('through', [['paid', 2]], 'B')),
  block(3, pay('end', [['self', 0]], 'C'), pay('tie', [['paid', 3]], 'B')),
];

async function harness(t, opts = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tbs-v2-'));
  const store = new DatabaseService({ dbPath: dir, logger });
  t.after(async () => { await store.close(); await rm(dir, { recursive: true, force: true }); });
  const blocks = chain(); const calls = [];
  const rpc = {
    getAddressFromScript(s) { return s.address || null; },
    getBlockchainInfo: async () => ({ chain: 'main', initialblockdownload: false, blocks: blocks.length - 1 }),
    async call(method, [key]) {
      if (method === 'getblockhash') return `b${key}`;
      if (method !== 'getblock') throw new Error('RPC not expected');
      calls.push(key); return blocks[Number(key.slice(1))];
    },
  };
  const args = { dbService: store, logger, satoshiAddresses: ['seed', 'other'], bitcoinRPC: rpc };
  const create = (override = {}) => {
    const { WindowSync } = require('../src/services/backgroundSyncService');
    assert.equal(typeof WindowSync, 'function', 'v2 scanner is not available');
    const s = new WindowSync({ ...args, ...opts, ...override });
    s.config.liveUtxoCacheSize = s.config.addressCacheSize = 1;
    s.dbReady = true; return s;
  };
  const db = await store.init();
  return { db, store, blocks, rpc, calls, create, args };
}

test('instances never borrow seeds from another scanner', async () => {
  const one = new BackgroundSyncService({ satoshiAddresses: ['seed'], logger });
  new BackgroundSyncService({ satoshiAddresses: ['other'], logger });
  const r = await one.processBlock(block(0, pay('one', [], 'seed', 'other')), {
    getMany: async keys => keys.map(() => undefined),
  });
  assert.deepEqual(r.created.map(x => x.record.a), ['seed']);
});

test('opt-in provenance preserves real vout, skips burns, keeps addressless, records first minimum vin', () => {
  const selected = [];
  const tx = pay('many', [['p', 0], ['p', 1], ['p', 2]], { hex: '6a' }, 'B', { hex: '00' }, { hex: 'ff'.repeat(10001) });
  const r = processBlockTaint({ tx: [tx] }, {
    getOutpoint: id => ({ a: id, d: id === 'p:0' ? 3 : 1, o: 'seed' }),
    onWinner: (id, index) => selected.push([id, index]), compact: true,
  });
  assert.deepEqual(selected, [['many', 1]]);
  assert.deepEqual(r.created.map(x => x.outpoint), ['many:1', 'many:2']);
  assert.deepEqual(r.created[1].record, { d: 2, a: null, o: 'seed' });
  assert.deepEqual(r.addresses[0].record, { d: 2, p: 'p:1', t: 'many', n: 1, o: 'seed', v: 1 });
});

test('v2 projection reads only external inputs then wallets, reopens one atomic commit', async t => {
  const { db, store, create } = await harness(t);
  const s = create(); await s.ensureSeedWallets(db);
  const reads = []; const get = db.getMany.bind(db);
  t.mock.method(db, 'getMany', async keys => { reads.push(keys); return get(keys); });
  await s.checkAndSync();
  assert.equal(s.lastError, null);
  assert.deepEqual(reads, [['u:outside:0'], ['a:A', 'a:B', 'a:C', 'a:other', 'a:seed']]);
  await store.close(); const reopened = await store.init();
  assert.deepEqual(await reopened.get('u:end:0'), { d: 3, a: 'C', o: 'other' });
  assert.equal(await reopened.get('i:paid'), 1);
  assert.equal(await reopened.get('i:self'), undefined);
  assert.equal((await reopened.get('a:A')).v, 0);
  assert.equal((await reopened.get('a:B')).t, 'through');
  assert.equal(await reopened.get(hop('A', 1)), 1);
  assert.equal(await reopened.get(hop('A', 2)), undefined);
  const cp = await reopened.get('scan_progress');
  assert.deepEqual([cp.schemaVersion, cp.lastBlock, cp.blockHash, cp.liveOutpoints, cp.taintedWallets], [4, 3, 'b3', 3, 5]);
  assert.deepEqual(await reopened.keys({ gte: 'u:', lt: 'u;' }).all(), ['u:end:0', 'u:through:0', 'u:tie:0']);
  assert.equal(s.getStatus().metrics.pipeline.window.transactions, 7);
});

test('v2 refuses inconsistent hashes, missing transactions and discontinuities before publication', async t => {
  const { db, create, blocks } = await harness(t);
  const scanner = create(); await scanner.ensureSeedWallets(db);
  for (const delta of [{ hash: 'wrong' }, { previousblockhash: 'oops' }, { height: 7 },
    { tx: [] }, { nTx: 3 }, { tx: [{ ...blocks[1].tx[0], txid: undefined }] }]) {
    blocks[1] = { ...chain()[1], ...delta };
    await assert.rejects(scanner.syncNewBlocks(0, 3, db), /Invalid block|Invalid transaction|Discontinuous/);
    assert.equal(await db.get('scan_progress'), undefined);
  }
});

test('adaptive windows publish whole blocks only; restart uses pinned policy and durable counts', async t => {
  const { db, create, store } = await harness(t, { maxItems: 1, maxBytes: 1 });
  const first = create(); await first.ensureSeedWallets(db); await first.checkAndSync();
  assert.equal((await db.get('scan_progress')).lastBlock, 0);
  await store.close();
  const different = create({ satoshiAddresses: ['seed', 'replaced'] });
  await different.checkAndSync(); assert.match(different.lastError.message, /policy/);
  const sync = create();
  for (let h = 1; h <= 3; h++) {
    await sync.checkAndSync(); assert.equal(sync.lastError, null);
    assert.equal((await (await store.init()).get('scan_progress')).lastBlock, h);
  }
  assert.deepEqual(sync.taintStats, { liveOutpoints: 3, taintedWallets: 5 });
});

test('write refusal does not publish counters, selectors, filters or a checkpoint; clean retry works', async t => {
  const { db, create, store } = await harness(t);
  const sync = create({ filterBytes: 1024 }); await sync.ensureSeedWallets(db);
  const lock = t.mock.method(store, 'withWriteLock', async () => { throw new Error('write refusal'); });
  await assert.rejects(sync.syncNewBlocks(0, 3, db), /write refusal/);
  assert.equal(await db.get('i:paid'), undefined); assert.equal(await db.get('scan_progress'), undefined);
  assert.equal(sync.lastProcessedBlock, null); assert.equal(sync.taintStats.liveOutpoints, 0);
  lock.mock.restore(); await sync.syncNewBlocks(0, 3, db);
  assert.equal((await db.get('a:C')).d, 3);
  assert.equal(sync.windowMetrics.addressSkips, 3);
});

test('fresh negatives never hide equal, improved or newly committed records; restart rebuilds the filter', async t => {
  const { db, create, store, blocks } = await harness(t, { filterBytes: 8192 });
  const s = create(); await s.ensureSeedWallets(db); await s.syncNewBlocks(0, 3, db);
  blocks.push(block(4, pay('newseed', [['clean-external', 0]], 'seed', 'unrelated'),
    pay('improve', [['newseed', 0]], 'C', 'A', 'D')));
  await s.syncNewBlocks(4, 4, db); assert.equal(await db.get(hop('C', 3)), undefined);
  assert.equal((await db.get('a:A')).t, 'paid'); assert.equal(await db.get('a:unrelated'), undefined);
  assert.equal(s.taintStats.taintedWallets, 6);
  await store.close(); const after = create();
  blocks.push(block(5, pay('late', [['improve', 0]], 'D')));
  await after.checkAndSync(); assert.equal(after.lastError, null);
  assert.equal(after.taintStats.taintedWallets, 6);
  assert.equal((await (await store.init()).get('a:D')).t, 'improve');
});

test('v2 never adopts a pre-existing legacy scan or writes seeds over it', async t => {
  const { db, create } = await harness(t);
  await db.put('scan_progress', { schemaVersion: 4, lastBlock: 0, blockHash: 'b0' });
  const s = create();
  await assert.rejects(s.ensureSeedWallets(db), /policy|legacy/);
  await assert.rejects(s.syncNewBlocks(1, 3, db), /policy|legacy/);
  assert.equal(await db.get('seeds_initialized'), undefined);
  assert.equal((await db.get('scan_progress')).lastBlock, 0);
});

test('a reorg before commit and short multi-reads are never treated as success', async t => {
  const { db, create, rpc } = await harness(t);
  const s = create(); await s.ensureSeedWallets(db);
  const get = t.mock.method(db, 'getMany', async () => []);
  await assert.rejects(s.syncNewBlocks(0, 3, db), /incomplete/i);
  get.mock.restore();
  const real = rpc.call.bind(rpc); let seen = false;
  rpc.call = async (method, args) => {
    if (method === 'getblock' && args[0] === 'b3') seen = true;
    if (method === 'getblockhash' && args[0] === 3 && seen) return 'fork';
    return real(method, args);
  };
  await assert.rejects(s.syncNewBlocks(0, 3, db), /canonical/i);
  assert.equal(await db.get('scan_progress'), undefined);
});

test('an A/B run can compare the baseline default with an explicitly isolated v2 engine', async t => {
  const { create } = await harness(t);
  assert.equal(create().getStatus().config.engine, 'window-v2');
  assert.notEqual(require('../src/services/backgroundSyncService').getStatus().config.engine, 'window-v2');
});

test('v2 counts exact committed window transactions and enforces a byte budget by itself', async t => {
  const { db, create } = await harness(t, { maxBytes: 2 });
  const s = create(); await s.ensureSeedWallets(db); await s.checkAndSync();
  const metrics = s.getStatus().metrics.pipeline;
  assert.equal(metrics.samples, 1);
  assert.equal(metrics.window.transactions, 2);
  assert.ok(metrics.window.transactionsPerSecond > 0);
  assert.equal(metrics.window.endBlock, 0);
});

test('a rejected batch cannot poison a retry or advance its generation', async t => {
  const { db, create } = await harness(t, { filterBytes: 32 });
  const s = create(); await s.ensureSeedWallets(db);
  const batch = db.batch.bind(db);
  let synchronous;
  const fault = t.mock.method(db, 'batch', () => {
    const b = batch();
    b.write = async options => { synchronous = options.sync; throw new Error('fsync error'); };
    return b;
  });
  await assert.rejects(s.syncNewBlocks(0, 3, db), /fsync error/);
  assert.equal(synchronous, true);
  assert.equal(s.durableCheckpoint.height, null);
  assert.equal(s.addressCache.size + s.liveCache.size, 0);
  assert.equal(s.filter, null);
  assert.equal(await db.get('a:A'), undefined);
  fault.mock.restore(); await s.syncNewBlocks(0, 3, db);
  assert.equal((await db.get('a:A')).d, 1);
});

test('legacy scanner refuses v2 marker before reconciling; v2 rejects a lost checkpoint', async t => {
  const { db, args, create } = await harness(t);
  const s = create(); await s.ensureSeedWallets(db); await s.checkAndSync();
  const v1 = new BackgroundSyncService(args);
  await assert.rejects(v1.ensureSeedWallets(db), /engine/i);
  await assert.rejects(v1.verifyCheckpoint(await db.get('scan_progress')), /engine/i);
  await db.del('scan_progress');
  await assert.rejects(create().syncNewBlocks(0, 3, db), /checkpoint/i);
});

test('v2 resolves a fresh isolated database and refuses implicit or legacy paths before opening', async t => {
  const { selectDatabase } = require('../src/services/windowSync');
  assert.equal(typeof selectDatabase, 'function');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tbs-select-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { SYNC_ENGINE: 'window-v2', DB_PATH: dir };
  assert.throws(() => selectDatabase(env), /TBS_V2_PATH/);
  assert.throws(() => selectDatabase({ ...env, TBS_V2_PATH: dir }), /isolated/i);
  const target = path.join(dir + '-separate', 'window-v2');
  assert.equal(selectDatabase({ ...env, TBS_V2_PATH: target }), target);
  assert.equal(selectDatabase({ DB_PATH: dir }), dir);
  assert.throws(() => selectDatabase({ SYNC_ENGINE: 'typo' }), /engine/i);
});

test('v2 startup does not publish an invalid transaction or progress over a dangling prevout', async t => {
  const { db, create, blocks } = await harness(t);
  const s = create(); await s.ensureSeedWallets(db);
  blocks[1].tx[0].vin[0].vout = 90;
  await assert.rejects(s.syncNewBlocks(0, 3, db), /outpoint/);
  assert.equal(await db.get('scan_progress'), undefined);
  blocks[1] = chain()[1];
  blocks[1].tx[0].vin.push({ txid: 'gen', vout: 0 });
  await assert.rejects(s.syncNewBlocks(0, 3, db), /Duplicate spend/);
  assert.equal(await db.get('scan_progress'), undefined);
});

test('same-degree later funding must never win; invalid historical state never becomes clean', async t => {
  const { db, create } = await harness(t);
  const s = create(); await s.ensureSeedWallets(db);
  await db.put('u:outside:0', { d: 1 });
  await assert.rejects(s.syncNewBlocks(0, 3, db), /provenance/);
  assert.equal(await db.get('scan_progress'), undefined);
});

test('the historical BIP30 duplicate coinbases are clean, not a second producer or a skipped block', async t => {
  const { db, create, blocks, rpc } = await harness(t);
  const s = create(); await s.ensureSeedWallets(db);
  const id = 'd5d27987d2a3dfc724e359870c6644b40e497bdc0589a033220fe15429d88599';
  const hash = '00000000000a4d0a398161ffc163c503763b1f4360639393e0e4c8e300e0caec';
  const original = { ...block(91812, pay(id, [], 'ordinary')), hash: 'b91812' };
  const cp = { lastBlock: 91811, blockHash: 'b91811', taintedWallets: 2, liveOutpoints: 0,
    engine: 'window-v2', policy: s.policy(), schemaVersion: 4 };
  await db.put('scan_progress', cp);
  await db.put('seeds_initialized', { ...await db.get('seeds_initialized'), lastBlock: 91811, blockHash: 'b91811' });
  blocks.length = 0;
  rpc.call = async (method, [key]) => {
    if (method === 'getblockhash') return key === 91842 ? hash : `b${key}`;
    if (key === hash) return { ...block(91842, pay(id, [], 'ordinary')), hash };
    if (key === 'b91812') return original;
    return block(Number(key.slice(1)), pay('regular' + key, [], 'ordinary'));
  };
  await s.syncNewBlocks(91812, 91842, db);
  assert.equal((await db.get('scan_progress')).lastBlock, 91842);
  assert.equal((await db.get('scan_progress')).liveOutpoints, 0);
});

test('malformed marker or same-height policy mismatch stays unavailable even at tip', async t => {
  const { db, create } = await harness(t);
  const s = create(); await s.ensureSeedWallets(db); await s.checkAndSync();
  const cp = await db.get('scan_progress'); assert.equal(cp.lastBlock, 3);
  await db.put('seeds_initialized', { ...await db.get('seeds_initialized'), count: 1 });
  await s.checkAndSync(); assert.equal(s.phase, 'retrying');
  assert.deepEqual(await db.get('scan_progress'), cp);
});

test('v2 never advances on an incomplete hop marker and recovers when the original is restored', async t => {
  const { db, create } = await harness(t);
  const s = create(); await s.ensureSeedWallets(db);
  const marker = await db.get('wallet_hop_index');
  for (const change of [{ cursor: 'a:unfinished' }, { complete: 1 }]) {
    await db.put('wallet_hop_index', { ...marker, ...change });
    await assert.rejects(s.syncNewBlocks(0, 3, db), /wallet checkpoint/);
    assert.equal(await db.get('scan_progress'), undefined);
  }
  await db.put('wallet_hop_index', marker); await s.checkAndSync();
  assert.equal((await db.get('scan_progress')).lastBlock, 3);
});

test('a broken v2 checkpoint cannot pass local seed restoration even when markers match', async t => {
  const { db, create } = await harness(t);
  const s = create(); await s.ensureSeedWallets(db); await s.checkAndSync();
  const cp = await db.get('scan_progress'); assert.equal(cp.lastBlock, 3);
  for (const delta of [{ engine: 'legacy' }, { policy: 'other' }, { schemaVersion: 3 }, { liveOutpoints: -1 }]) {
    await db.put('scan_progress', { ...cp, ...delta });
    await assert.rejects(create().ensureSeedWallets(db), /checkpoint/i);
  }
});

test('v2 rejects a non-mainnet tip before committing and clears a recovered error at the same height', async t => {
  const { db, create, rpc } = await harness(t);
  const s = create(); await s.ensureSeedWallets(db);
  rpc.getBlockchainInfo = async () => ({ chain: 'regtest', blocks: 3 });
  await s.checkAndSync(); assert.equal(await db.get('scan_progress'), undefined);
  rpc.getBlockchainInfo = async () => ({ chain: 'main', blocks: 3, initialblockdownload: false });
  await s.checkAndSync(); assert.equal(s.lastProcessedBlock, 3);
  rpc.getBlockchainInfo = async () => ({ chain: 'main', blocks: 3, initialblockdownload: true });
  await s.checkAndSync(); assert.equal(s.phase, 'retrying');
  rpc.getBlockchainInfo = async () => ({ chain: 'main', blocks: 3, initialblockdownload: false });
  await s.checkAndSync(); assert.equal(s.lastError, null);
});

test('caught-up v2 clears a previous RPC failure without replaying transactions', async t => {
  const { db, create, rpc, calls } = await harness(t);
  const s = create(); await s.ensureSeedWallets(db); await s.checkAndSync();
  const before = calls.length; assert.equal(before, 4);
  const healthy = rpc.getBlockchainInfo;
  rpc.getBlockchainInfo = async () => { throw new Error('RPC offline'); };
  await s.checkAndSync(); assert.match(s.lastError.message, /offline/);
  rpc.getBlockchainInfo = healthy;
  await s.checkAndSync(); assert.equal(s.lastError, null); assert.equal(calls.length, before);
});

test('native open retry reaches a committed pilot window and a queryable hop index', async t => {
  const { startWithRetry } = require('../src/services/startupRetry');
  const { WalletIndexService } = require('../src/services/walletIndexService');
  const { store, create } = await harness(t);
  await store.close();
  const createDb = store.createDatabase;
  let opens = 0;
  store.createDatabase = (...args) => {
    if (++opens !== 1) return createDb(...args);
    const cause = Object.assign(new Error('stale handle'), { code: 'LEVEL_IO_ERROR' });
    return { status: 'opening', async open() {
      throw Object.assign(new Error('Database failed to open', { cause }), { code: 'LEVEL_DATABASE_NOT_OPEN' });
    } };
  };
  const scanner = create();
  const index = new WalletIndexService({ dbService: store, logger });
  // Accelerate the single scheduled retry without changing LevelDB timers.
  const original = global.setTimeout;
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => original(fn, ms === 30000 ? 1 : ms, ...args));
  const { promise, resolve } = Promise.withResolvers();
  const stop = startWithRetry(async () => {
    const db = await store.init();
    await scanner.ensureSeedWallets(db);
    await scanner.checkAndSync();
    resolve(await index.restoreCompleted());
  }, logger);
  const timeout = original(() => resolve(false), 2000);
  try {
    assert.equal(await promise, true);
    assert.equal(opens, 2);
    const db = await store.init();
    assert.equal((await db.get('scan_progress')).lastBlock, 3);
    assert.equal(index.isReady(), true);
    assert.equal((await db.get('a:C')).d, 3);
    assert.equal(await db.get(hop('C', 3)), 1);
  } finally { clearTimeout(timeout); await stop(); }
});
