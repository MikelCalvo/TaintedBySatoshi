const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
process.env.BITCOIN_RPC_USER = process.env.BITCOIN_RPC_PASS = 'offline';
const { WindowSync } = require('../src/services/backgroundSyncService');
const { DatabaseService } = require('../src/services/dbService');
const { PATOSHI_BLOCKS } = require('../src/data/patoshiBlocks');

// Run the actual seed loader with a temporary module entry. Never write into data/.
test('v2 requires metadata coverage for all expected heights before seeding', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tbs-seeds-'));
  const logger = { info() {}, warn() {}, error() {} };
  const store = new DatabaseService({ dbPath: dir, logger });
  const seedPath = path.join(__dirname, '../data/satoshiAddresses.js');
  const original = require.cache[seedPath];
  const resolve = require('node:module')._resolveFilename;
  t.mock.method(require('node:module'), '_resolveFilename', function (name, ...args) {
    if (name === '../../data/satoshiAddresses') return seedPath;
    return resolve.call(this, name, ...args);
  });
  const exists = fs.existsSync;
  t.mock.method(fs, 'existsSync', p => p === seedPath || exists(p));
  t.after(async () => {
    if (original) require.cache[seedPath] = original; else delete require.cache[seedPath];
    await store.close(); fs.rmSync(dir, { recursive: true, force: true });
  });
  require.cache[seedPath] = { loaded: true, exports: {
    SATOSHI_ADDRESSES: ['seed'], ADDRESS_METADATA: { seed: { blockHeight: 0 } },
  } };
  const sync = new WindowSync({ logger, dbService: store });
  await assert.rejects(sync.ensureInitialized(), /incomplete seed/i);
  assert.equal(await (await store.init()).get('seeds_initialized'), undefined);
  assert.ok(PATOSHI_BLOCKS.length > 20000);
});

test('seed extraction fails on the first missing block and cannot publish partial seeds', async t => {
  const rpc = require('../src/services/bitcoinRPC');
  const { extractPatoshiAddresses } = require('../src/scripts/extractPatoshiAddresses');
  const original = [...PATOSHI_BLOCKS];
  t.after(() => PATOSHI_BLOCKS.splice(0, PATOSHI_BLOCKS.length, ...original));
  PATOSHI_BLOCKS.splice(0, PATOSHI_BLOCKS.length, 3);
  t.mock.method(rpc, 'initialize', async () => {});
  t.mock.method(rpc, 'call', async () => { throw new Error('injected RPC interruption'); });
  const write = t.mock.method(fs, 'writeFileSync', () => { throw new Error('unexpected publication'); });
  await assert.rejects(extractPatoshiAddresses(), /injected RPC interruption/);
  assert.equal(write.mock.callCount(), 0);
});
