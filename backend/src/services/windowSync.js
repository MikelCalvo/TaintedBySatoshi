// Opt-in only. One owner per isolated LevelDB; no conversion of a legacy DB.
const { createHash } = require('node:crypto');
const { processBlockTaint, netMutations, isUnspendable } = require('./taintEngine');
const { walletHopIndexKey: hop } = require('./walletIndexKeys');

const ENGINE = 'window-v2';
const PAGE = 4096;
const bip30 = new Map([
  ['00000000000a4d0a398161ffc163c503763b1f4360639393e0e4c8e300e0caec',
    'd5d27987d2a3dfc724e359870c6644b40e497bdc0589a033220fe15429d88599'],
  ['00000000000743f190a18c5577a3c2d2a1f610ae9601ac046a38084ccb7cd721',
    'e3bf3d07d4b0375638d5f1db5255fe07ba2c4cb067cd81b84ee974b6585fb468'],
]);

// The opt-in engine always uses a dedicated leaf. Refuse aliases, including
// symlinks to the active tree, before opening LevelDB (opening can recover WAL).
function configuredDatabase(env) {
  const path = require('node:path');
  if (!env.SYNC_ENGINE || env.SYNC_ENGINE === 'legacy') return env.DB_PATH || path.resolve(__dirname, '../../data');
  if (env.SYNC_ENGINE !== ENGINE) throw new Error('Unknown sync engine');
  if (!env.TBS_V2_PATH || !path.isAbsolute(env.TBS_V2_PATH)) throw new Error('Absolute TBS_V2_PATH required');
  return path.resolve(env.TBS_V2_PATH);
}

function selectDatabase(env) {
  const path = require('node:path');
  const fs = require('node:fs');
  const root = configuredDatabase(env);
  if (env.SYNC_ENGINE !== ENGINE) {
    if (fs.lstatSync(path.join(root, 'TBS-V2'), { throwIfNoEntry: false })) {
      throw new Error('Different database engine: window-v2');
    }
    return root;
  }
  const legacy = env.DB_PATH || path.resolve(__dirname, '../../data');
  function canonical(p) {
    try { return fs.realpathSync(p); }
    catch (e) {
      if (e.code !== 'ENOENT' || path.dirname(p) === p) throw e;
      return path.join(canonical(path.dirname(p)), path.basename(p));
    }
  }
  const protectedPaths = [legacy, env.ANALYTICS_DB_PATH || path.resolve(__dirname, '../../data/analytics')];
  const candidate = root.toLowerCase();
  const overlaps = protectedPaths.some(p => {
    const primary = canonical(path.resolve(p)).toLowerCase();
    return primary === candidate || primary.startsWith(candidate + path.sep) ||
      candidate.startsWith(primary + path.sep) || primary === path.parse(primary).root;
  });
  if (path.basename(root) !== ENGINE || canonical(root) !== root || overlaps) {
    throw new Error('Expected isolated window-v2 database');
  }
  if (fs.lstatSync(root, { throwIfNoEntry: false }) && fs.readdirSync(root).length) {
    const file = path.join(root, 'TBS-V2');
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size !== 10 || fs.readFileSync(file, 'utf8') !== 'window-v2\n') {
      throw new Error('Missing or invalid window-v2 marker');
    }
  }
  return root;
}


// A complete generation can rule out a key. Positive answers are never authoritative.
class Membership {
  constructor(bytes) {
    this.bits = new Uint8Array(bytes);
  }
  probe(key, add = false) {
    let h = 2166136261;
    for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
    const step = (h >>> 17 | h << 15) | 1;
    for (let i = 0; i < 7; i++, h = (h + step) >>> 0) {
      const idx = (h >>> 3) % this.bits.length;
      const mask = 1 << (h & 7);
      if (add) this.bits[idx] |= mask;
      else if (!(this.bits[idx] & mask)) return false;
    }
    return true;
  }
}

function projectBlock(block, height, hash, rpc) {
  if (!hash || block?.height !== height || block.hash !== hash || !Array.isArray(block.tx) ||
      !block.tx.length || block.nTx !== block.tx.length) throw new Error(`Invalid block ${height}`);
  let items = 0;
  const tx = block.tx.map(t => {
    if (!t.txid || !Array.isArray(t.vin) || !Array.isArray(t.vout) || !t.vin.length || !t.vout.length) {
      throw new Error(`Invalid transaction at ${height}`);
    }
    items += t.vin.length + t.vout.length + 1;
    const vin = t.vin.map(input => {
      if (input.coinbase != null) return { coinbase: true };
      if (!input.txid || !Number.isSafeInteger(input.vout) || input.vout < 0) throw new Error('Invalid input');
      return { txid: input.txid, vout: input.vout };
    });
    const vout = t.vout.map(({ n, value, scriptPubKey }, i) => {
      if (n !== i || !Number.isFinite(value) || value < 0 || typeof scriptPubKey?.hex !== 'string') {
        throw new Error(`Invalid output at ${height}`);
      }
      const address = rpc.getAddressFromScript(scriptPubKey);
      return { value, scriptPubKey: { address }, unspendable: isUnspendable(scriptPubKey) };
    });
    return { txid: t.txid, vin, vout };
  });
  const bytes = Buffer.byteLength(JSON.stringify(tx));
  return { height, hash, parent: block.previousblockhash, tx, items, bytes };
}

// Keep at most one bounded fetch group ahead, not two full verbose windows.
async function fetchWindow(sync, start, end, parent) {
  const rpc = sync.bitcoinRPC;
  const blocks = [];
  let bytes = 0, items = 0, transactions = 0;
  const width = Math.min(4, sync.config.prefetchConcurrency);
  for (let h = start; h <= end; h += width) {
    const group = await Promise.allSettled(Array.from({ length: Math.min(width, end - h + 1) }, async (_, j) => {
      const height = h + j;
      const hash = await rpc.call('getblockhash', [height]);
      return projectBlock(await rpc.call('getblock', [hash, 2]), height, hash, rpc);
    }));
    for (const result of group) {
      if (result.status === 'rejected') throw result.reason;
      const b = result.value;
      if (b.height && b.parent !== parent) throw new Error(`Discontinuous chain at ${b.height}`);
      if (blocks.length && (bytes + b.bytes > sync.maxBytes || items + b.items > sync.maxItems)) {
        return { blocks, bytes, items, transactions };
      }
      blocks.push(b);
      parent = b.hash;
      bytes += b.bytes;
      items += b.items;
      transactions += b.tx.length;
      if (bytes >= sync.maxBytes || items >= sync.maxItems) return { blocks, bytes, items, transactions };
    }
  }
  return { blocks, bytes, items, transactions };
}

async function lookup(db, prefix, keys, consume) {
  keys.sort();
  for (let start = 0; start < keys.length; start += PAGE) {
    const page = keys.slice(start, start + PAGE);
    const result = await db.getMany(page.map(k => prefix + k));
    if (result.length !== page.length) throw new Error('Incomplete LevelDB read');
    for (let i = 0; i < page.length; i++) {
      if (result[i] === undefined) continue;
      if (!Number.isSafeInteger(result[i]?.d) || result[i].d < 0) throw new Error('Invalid stored degree');
      consume(page[i], result[i]);
    }
  }
}

// Only the ordered prefix may establish that an input was produced locally,
// including clean outputs. The transaction hash by itself is not a vout check.
async function inputs(sync, db, blocks, metrics) {
  const consumed = new Set();
  const producers = new Map(), missing = [], live = new Map();
  for (const { tx, hash } of blocks) {
    for (const t of tx) {
      for (const v of t.vin) {
        if (v.coinbase) continue;
        const k = `${v.txid}:${v.vout}`;
        if (consumed.has(k)) throw new Error('Duplicate spend in window');
        consumed.add(k);
        if (producers.has(v.txid)) {
          if (v.vout >= producers.get(v.txid)) throw new Error('Invalid internal outpoint');
          continue;
        }
        const cached = sync.getCachedLiveOutpoint(k);
        if (cached) live.set(k, cached);
        else missing.push(k);
      }
      if (producers.has(t.txid)) {
        // BIP30: the two historical overwrites can fall inside a single
        // window. Neither coinbase pays a tracked seed on mainnet.
        if (bip30.get(hash) !== t.txid || !t.vin[0]?.coinbase ||
            t.vout.some(o => sync.seedSet.has(o.scriptPubKey.address))) {
          throw new Error('Duplicate producer in window');
        }
      }
      producers.set(t.txid, t.vout.length);
    }
  }
  metrics.externalOutpoints = missing.length;
  await lookup(db, 'u:', missing, (k, r) => {
    if (!sync.seedSet.has(r.o) || !(r.a === null || typeof r.a === 'string')) {
      throw new Error('Invalid live outpoint provenance');
    }
    live.set(k, r);
  });
  return live;
}

function propagate(sync, blocks, live, batch) {
  const created = new Map(), spent = new Set(), winners = new Map();
  const options = {
    compact: true, isSeedAddress: a => sync.seedSet.has(a), maxDegree: sync.config.maxDegree,
    getOutpoint: id => created.get(id) || live.get(id),
    onWinner: (txid, vin) => batch.put(`i:${txid}`, vin),
  };
  for (const block of blocks) {
    sync.currentBlock = block.height;
    const m = netMutations(processBlockTaint(block, options));
    for (const key of m.spent) {
      if (created.delete(key)) continue;
      if (!live.delete(key)) throw new Error('Missing external spend');
      spent.add(key);
    }
    for (const { outpoint, record } of m.created) created.set(outpoint, record);
    for (const { address, record } of m.addresses) {
      // Strict improvement preserves the earliest output on a tie, even after reduction.
      if (!winners.has(address) || winners.get(address).d > record.d) winners.set(address, record);
    }
  }
  for (const key of spent) batch.del(`u:${key}`);
  for (const [key, record] of created) batch.put(`u:${key}`, record);
  return { created, spent, winners };
}

async function projectWallets(sync, db, batch, winners, metrics) {
  const missing = [], degrees = new Map();
  for (const a of winners.keys()) {
    const d = sync.getCachedAddress(a);
    if (d !== undefined) degrees.set(a, d);
    else if (sync.filter && !sync.filter.probe(a)) metrics.addressSkips++;
    else missing.push(a);
  }
  metrics.addressPrefetchKeys = missing.length;
  await lookup(db, 'a:', missing, (a, r) => degrees.set(a, r.d));
  let added = 0;
  for (const [a, r] of winners) {
    const old = degrees.get(a);
    if (old !== undefined && old <= r.d) continue;
    if (old === undefined) added++;
    else batch.del(hop(a, old));
    batch.put(`a:${a}`, r);
    batch.put(hop(a, r.d), 1);
    degrees.set(a, r.d);
    metrics.addressWrites++;
  }
  return { added, degrees };
}

function windowScanner(Base, schemaVersion) {
  return class WindowSync extends Base {
    constructor(options = {}) {
      super(options);
      this.maxBytes = options.maxBytes ?? 16 * 1024 * 1024;
      this.maxItems = options.maxItems ?? 200000;
      this.filterBytes = options.filterBytes ?? 0;
      if (![this.maxBytes, this.maxItems, this.filterBytes].every(Number.isSafeInteger) ||
          this.maxBytes < 1 || this.maxItems < 1 || this.filterBytes < 0 || this.filterBytes > 256 * 1024 * 1024) {
        throw new Error('Invalid window budget');
      }
    }

    getStatus() {
      const status = super.getStatus();
      Object.assign(status.config, { engine: ENGINE, maxBytes: this.maxBytes,
        maxItems: this.maxItems, filterBytes: this.filterBytes });
      return status;
    }

    getPipelineMetrics() {
      const p = super.getPipelineMetrics();
      const w = p.window;
      if (!w) return p;
      p.samples = w.blocks;
      for (const key of ['total', 'inputLookup', 'addressPrefetch', 'commit', 'processing']) {
        p.averageMs[key] = w[key + 'Ms'] / w.blocks;
      }
      return p;
    }

    validateSeedData(data) {
      const { PATOSHI_BLOCKS } = require('../data/patoshiBlocks');
      const expected = new Set([0, 1, 2, ...PATOSHI_BLOCKS]);
      const actual = new Set(this.seedAddresses.map(a => data.ADDRESS_METADATA?.[a]?.blockHeight));
      if (expected.size !== actual.size || [...expected].some(h => !actual.has(h))) {
        throw new Error('Incomplete seed metadata; rebuild the seed file before starting v2');
      }
    }

    policy() {
      if (!this.seedSet.size || this.seedSet.size !== this.seedAddresses.length) throw new Error('Invalid seed policy');
      return createHash('sha256').update(JSON.stringify([ENGINE, this.config.maxDegree,
        [...this.seedSet].sort()])).digest('hex');
    }

    async ensureSeedWallets(db) {
      const policy = this.policy();
      const marker = await db.get('seeds_initialized');
      if (marker) {
        const cp = await db.get('scan_progress');
        await this.checkGeneration(db, cp, marker);
        this.taintStats.taintedWallets = cp?.taintedWallets ?? marker.count;
        return;
      }
      if ((await db.keys({ limit: 1 }).all()).length) throw new Error('Missing policy on nonempty or legacy database');
      const batch = db.batch();
      for (const a of this.seedSet) {
        batch.put(`a:${a}`, this.seedRecord(a));
        batch.put(hop(a, 0), 1);
      }
      batch.put('seeds_initialized', { count: this.seedSet.size, policy, progressCounted: true });
      batch.put('wallet_hop_index', { version: 1, complete: true, indexed: this.seedSet.size, cursor: null });
      await batch.write({ sync: true });
      this.taintStats.taintedWallets = this.seedSet.size;
    }

    validateTip(info) {
      if (info?.chain !== 'main' || info.initialblockdownload !== false ||
          !Number.isSafeInteger(info.blocks) || info.blocks < 0) {
        throw new Error('Expected a synchronized mainnet node');
      }
    }

    async checkGeneration(db, cp, marker) {
      if (cp !== undefined) this.validateCheckpoint(cp);
      if (marker?.policy !== this.policy() || marker.count !== this.seedSet.size || marker.progressCounted !== true) {
        throw new Error('Incompatible seed policy');
      }
      if ((marker.lastBlock ?? -1) !== (cp?.lastBlock ?? -1) || marker.blockHash !== cp?.blockHash) {
        throw new Error('Missing or inconsistent checkpoint');
      }
      const index = await db.get('wallet_hop_index');
      if (index?.complete !== true || index.version !== 1 || index.cursor !== null || index.indexed !== (cp?.taintedWallets ?? this.seedSet.size)) {
        throw new Error('Inconsistent wallet checkpoint');
      }
    }

    validateCheckpoint(cp) {
      if (cp?.schemaVersion !== schemaVersion || cp.policy !== this.policy() || cp.engine !== ENGINE ||
          typeof cp.blockHash !== 'string' || !cp.blockHash || cp.taintedWallets < this.seedSet.size ||
          ![cp.lastBlock, cp.liveOutpoints, cp.taintedWallets].every(n => Number.isSafeInteger(n) && n >= 0)) {
        throw new Error('Incompatible checkpoint policy');
      }
    }

    async verifyCheckpoint(cp) {
      if (cp === undefined) return;
      this.validateCheckpoint(cp);
      await super.verifyCheckpoint(cp);
    }

    invalidate() {
      this.filter = null;
      this.generation = null;
      this.liveCache.clear();
      this.addressCache.clear();
    }

    async prepare(db, cp) {
      if (this.generation?.db === db && this.generation.hash === cp?.blockHash &&
          this.generation.epoch === this.dbService.walletRevision) return;
      this.invalidate();
      if (!this.filterBytes) return;
      const next = new Membership(this.filterBytes);
      let count = 0;
      for await (const k of db.keys({ gte: 'a:', lt: 'a;', fillCache: false })) {
        next.probe(k.slice(2), true); count++;
      }
      if (count !== (cp?.taintedWallets ?? this.seedSet.size)) throw new Error('Wallet count mismatch');
      this.filter = next;
    }

    async syncNewBlocks(start, end, db) {
      const began = this.now();
      try {
        const cp = await db.get('scan_progress');
        await this.verifyCheckpoint(cp);
        if (start !== (cp?.lastBlock ?? -1) + 1 || !Number.isSafeInteger(end) || end < start ||
            end - start >= this.config.chunkSize) throw new Error('Noncontiguous window');
        const policy = this.policy();
        const marker = await db.get('seeds_initialized');
        if (marker?.policy !== policy) throw new Error('Missing or incompatible seed policy');
        await this.checkGeneration(db, cp, marker);
        const frame = await fetchWindow(this, start, end, cp?.blockHash);
        const prefetchMs = this.now() - began;
        const last = frame.blocks.at(-1);
        const metrics = { startBlock: start, endBlock: last.height, blocks: frame.blocks.length,
          transactions: frame.transactions, projectedBytes: frame.bytes, items: frame.items,
          addressWrites: 0, addressSkips: 0, prefetchMs, prefetchWaitMs: prefetchMs };
        await this.dbService.withWriteLock(async () => {
          const actual = await db.get('scan_progress');
          if (actual?.blockHash !== cp?.blockHash || actual?.lastBlock !== cp?.lastBlock) throw new Error('Stale window');
          await this.prepare(db, cp);
          const batch = db.batch();
          try {
            const before = this.now();
            const live = await inputs(this, db, frame.blocks, metrics);
            metrics.inputLookupMs = this.now() - before;
            const { created, spent, winners } = propagate(this, frame.blocks, live, batch);
            const projection = this.now();
            const { added, degrees } = await projectWallets(this, db, batch, winners, metrics);
            metrics.addressPrefetchMs = this.now() - projection;
            const count = (cp?.liveOutpoints ?? 0) + created.size - spent.size;
            const wallets = (cp?.taintedWallets ?? this.seedSet.size) + added;
            if (count < 0) throw new Error('Inconsistent outpoint count');
            if (await this.bitcoinRPC.call('getblockhash', [last.height]) !== last.hash) {
              throw new Error('Window no longer canonical');
            }
            const timestamp = Date.now();
            batch.put('wallet_hop_index', { version: 1, complete: true, indexed: wallets, cursor: null });
            batch.put('seeds_initialized', { ...marker, lastBlock: last.height, blockHash: last.hash });
            batch.put('scan_progress', { schemaVersion, policy, engine: ENGINE, lastBlock: last.height,
              blockHash: last.hash, lastUpdated: timestamp, liveOutpoints: count, taintedWallets: wallets });
            const committing = this.now();
            metrics.processingMs = committing - before;
            await batch.write({ sync: true });
            metrics.commitMs = this.now() - committing;
            this.taintStats = { liveOutpoints: count, taintedWallets: wallets };
            this.syncStats.addressesUpdated += added;
            this.syncStats.blocksProcessed += metrics.blocks;
            this.syncStats.lastSyncTime = new Date().toISOString();
            this.recordCommittedBlock(last.height, last.hash, timestamp);
            for (const k of spent) this.liveCache.delete(k);
            for (const [k, r] of created) this.rememberLiveOutpoint(k, r);
            for (const [a, d] of degrees) {
              this.rememberAddress(a, d);
              this.filter?.probe(a, true);
            }
            this.generation = { db, hash: last.hash, epoch: this.dbService.walletRevision };
          } finally {
            await batch.close();
          }
        });
        metrics.totalMs = this.now() - began;
        metrics.blocksPerSecond = 1000 * metrics.blocks / Math.max(1, metrics.totalMs);
        metrics.transactionsPerSecond = 1000 * metrics.transactions / Math.max(1, metrics.totalMs);
        this.windowMetrics = metrics;
        this.lastError = null;
      } catch (error) {
        this.invalidate();
        throw error;
      }
    }
  };
}

module.exports = { windowScanner, projectBlock, configuredDatabase, selectDatabase };
