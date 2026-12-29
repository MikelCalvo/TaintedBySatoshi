// Offline replay, never opens DB_PATH or talks to Bitcoin Core. Only trusted,
// local, consecutive samples. External marks and starting wallets are synthetic.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { gunzipSync } = require('node:zlib');
const { performance } = require('node:perf_hooks');
process.env.BITCOIN_RPC_USER = process.env.BITCOIN_RPC_PASS = 'offline';
process.env.BITCOIN_RPC_HOST = '127.0.0.1';
process.env.SYNC_ENGINE = 'legacy';
const { DatabaseService } = require('../services/dbService');
const { BackgroundSyncService, WindowSync } = require('../services/backgroundSyncService');
const { walletHopIndexKey: hop } = require('../services/walletIndexKeys');
const decoder = require('../services/bitcoinRPC');
const logger = { info() {}, error() {}, warn() {} };
const seeds = ['initial-A', 'initial-B'];
const mixed = process.argv.includes('--mixed');
const reverse = process.argv.includes('--reverse');
const round = value => Math.round(value * 100) / 100;

function fixture(rows, { start, checked, count }) {
  assert.ok(start > 0 && rows.length <= 500 && rows.length === checked - start + 1);
  const inputs = new Map(), addresses = new Set(), burns = new Set(), seen = new Set();
  const hashes = new Map([[start - 1, rows[0].prev]]);
  const blocks = new Map();
  for (const [j, row] of rows.entries()) {
    assert.equal(row.height, start + j);
    assert.equal(row.prev, hashes.get(row.height - 1));
    hashes.set(row.height, row.hash);
    const tx = row.tx.map(([txid, ins, outs]) => {
      assert.ok(!seen.has(txid));
      const vin = ins.map(([id, vout]) => {
        if (!seen.has(id)) {
          const n = parseInt(id.slice(-7), 16) + vout;
          if (!mixed || n % 5 === 0) {
            inputs.set(`${id}:${vout}`, { d: 1 + n % (mixed ? 3 : 89), a: `fixture-${n}`,
              o: seeds[n % 2], p: 'previous', t: id, n: 1 });
          }
        }
        return { txid: id, vout };
      });
      if (!ins.length) vin.push({ coinbase: '00' });
      const vout = outs.map(([address, value, burn, pubkey], n) => {
        const scriptPubKey = { address, hex: burn ? '6a' : '51' };
        if (pubkey) Object.assign(scriptPubKey, { type: 'pubkey', asm: pubkey });
        if (address) addresses.add(address);
        if (burn) burns.add(`u:${txid}:${n}`);
        return { n, scriptPubKey, value };
      });
      seen.add(txid); return { txid, vin, vout };
    });
    blocks.set(row.hash, { hash: row.hash, height: row.height, previousblockhash: row.prev, tx, nTx: tx.length });
  }
  assert.equal(seen.size, count);
  const rpc = {
    getAddressFromScript: decoder.getAddressFromScript.bind(decoder),
    async call(method, [key]) {
      if (method === 'getblockhash') return hashes.get(key);
      if (method === 'getblock') return blocks.get(key);
      throw new Error('Unexpected RPC');
    },
    async getBlocksWindow(lo, hi) {
      return Array.from({ length: hi - lo + 1 }, (_, j) => {
        const height = lo + j, hash = hashes.get(height);
        return { height, hash, block: blocks.get(hash) };
      });
    },
  };
  return { inputs, addresses, burns, hashes, rpc, start, checked, count };
}

async function preload(sync, db, f, v2) {
  await sync.ensureSeedWallets(db);
  const batch = db.batch();
  for (const [k, r] of f.inputs) batch.put('u:' + k, r);
  let wallets = seeds.length, i = 0;
  for (const a of f.addresses) {
    if (++i % 4 >= 2) continue;
    const d = i % 4 === 1 ? 1 : 500;
    batch.put('a:' + a, { d, p: null, t: null, n: 0, o: seeds[0] });
    batch.put(hop(a, d), 1); wallets++;
  }
  const lastBlock = f.start - 1, blockHash = f.hashes.get(lastBlock);
  const cp = { schemaVersion: 4, lastBlock, blockHash, liveOutpoints: f.inputs.size, taintedWallets: wallets };
  if (v2) {
    cp.engine = 'window-v2'; cp.policy = sync.policy();
    batch.put('seeds_initialized', { ...await db.get('seeds_initialized'), lastBlock, blockHash });
    batch.put('wallet_hop_index', { version: 1, indexed: wallets, cursor: null, complete: true });
  }
  batch.put('scan_progress', cp);
  await batch.write({ sync: true });
  sync.taintStats = { liveOutpoints: f.inputs.size, taintedWallets: wallets };
}

async function measure(dir, f, v2) {
  const store = new DatabaseService({ dbPath: dir, logger, environment: {} });
  const Type = v2 ? WindowSync : BackgroundSyncService;
  const s = new Type({ dbService: store, logger, bitcoinRPC: f.rpc,
    satoshiAddresses: seeds, filterBytes: 32 * 1024 * 1024 });
  Object.assign(s.config, { maxDegree: 0, chunkSize: 100, liveUtxoCacheSize: 250000, addressCacheSize: 250000 });
  try {
    await preload(s, await store.init(), f, v2);
    await store.close();
    const db = await store.init();
    const result = { inputReads: 0, walletReads: 0, commits: 0, burned: 0, wallets: 0,
      markers: 0, live: 0, selectors: 0, selectorBytes: 0, liveBytes: 0, logicalBytes: 0 };
    const get = db.getMany.bind(db);
    db.getMany = (keys, ...args) => {
      if (keys[0]?.startsWith('a:')) result.walletReads += keys.length;
      if (keys[0]?.startsWith('u:')) result.inputReads += keys.length;
      return get(keys, ...args);
    };
    // Force the same sync durability for the legacy control.
    const batch = db.batch.bind(db);
    db.batch = () => {
      const b = batch(), write = b.write.bind(b);
      b.write = options => write({ ...options, sync: true });
      return b;
    };
    const started = performance.now();
    let next = f.start;
    while (next <= f.checked) {
      await s.syncNewBlocks(next, Math.min(next + 99, f.checked), db);
      const cp = await db.get('scan_progress');
      assert.ok(cp.lastBlock >= next && cp.lastBlock <= f.checked);
      assert.equal(cp.blockHash, f.hashes.get(cp.lastBlock));
      next = cp.lastBlock + 1; result.commits++;
    }
    await store.close();
    const reopened = await store.init();
    const cp = await reopened.get('scan_progress');
    assert.equal(cp.lastBlock, f.checked); assert.equal(cp.blockHash, f.hashes.get(f.checked));
    assert.equal(cp.schemaVersion, 4);
    const elapsed = performance.now() - started;
    result.ms = round(elapsed); result.txPerSecond = round(1000 * f.count / elapsed);
    const digest = createHash('sha256');
    const compactStart = performance.now();
    await reopened.compactRange('', '~');
    result.compactionMs = round(performance.now() - compactStart);
    const after = await reopened.get('scan_progress'); assert.deepEqual(after, cp);
    for await (const [k, r] of reopened.iterator({ fillCache: false })) {
      const bytes = Buffer.byteLength(k) + Buffer.byteLength(JSON.stringify(r));
      result.logicalBytes += bytes;
      let tuple;
      if (k.startsWith('u:')) {
        result.live++; result.liveBytes += bytes;
        if (f.burns.has(k)) { result.burned++; continue; }
        tuple = [k, r.d, r.a, r.o];
      } else if (k.startsWith('a:')) {
        result.wallets++; tuple = [k, r.d, r.p, r.t, r.n, r.o];
      } else if (k.startsWith('h:')) {
        result.markers++; tuple = [k, r];
      } else if (k.startsWith('i:')) {
        assert.ok(Number.isSafeInteger(r) && r >= 0); result.selectors++; result.selectorBytes += bytes;
      }
      if (tuple) digest.update(JSON.stringify(tuple) + '\n');
    }
    assert.equal(result.wallets, cp.taintedWallets); assert.equal(result.live, cp.liveOutpoints);
    assert.equal(result.markers, result.wallets);
    result.digest = digest.digest('hex');
    result.sstBytes = fs.readdirSync(dir).filter(x => x.endsWith('.ldb'))
      .reduce((n, file) => n + fs.statSync(path.join(dir, file)).size, 0);
    return result;
  } finally { await store.close(); }
}

async function main() {
  const input = process.argv[2];
  assert.ok(input && fs.statSync(input).size < 100 * 1024 * 1024, 'Expected a bounded gzip fixture');
  const raw = gunzipSync(fs.readFileSync(input), { maxOutputLength: 256 * 1024 * 1024 });
  let rows = [];
  for (const line of raw.toString().trim().split('\n')) {
    const row = JSON.parse(line);
    if (!row.checked) { rows.push(row); continue; }
    const f = fixture(rows, row); rows = [];
    const report = { range: [f.start, f.checked], tx: f.count, synthetic: mixed ? 'mixed' : 'dense', reverse };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tbs-bench-'));
    try {
      for (const v2 of (reverse ? [true, false] : [false, true])) {
        const name = v2 ? 'v2' : 'legacy';
        report[name] = await measure(path.join(dir, name), f, v2);
      }
      assert.equal(report.legacy.digest, report.v2.digest);
      assert.equal(report.legacy.live - report.legacy.burned, report.v2.live);
      assert.equal(report.v2.burned, 0);
      report.verified = true;
      console.log(JSON.stringify(report));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  assert.equal(rows.length, 0);
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
