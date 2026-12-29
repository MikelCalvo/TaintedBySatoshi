function outpointKey(txid, vout) {
  return `${txid}:${vout}`;
}

function compactRecord({ degree, address, parent, txHash, amount, origin }) {
  return {
    d: degree,
    a: address || null,
    p: parent || null,
    t: txHash,
    n: amount,
    o: origin || null,
  };
}

function addressRecord(record) {
  return {
    d: record.d,
    p: record.p,
    t: record.t,
    n: record.n,
    o: record.o,
  };
}

function mergeAddressRecord(existing, candidate) {
  if (!candidate || !Number.isInteger(candidate.d) || candidate.d < 0) {
    return null;
  }
  if (!existing || existing.d > candidate.d) {
    return {
      d: candidate.d,
      p: candidate.p || null,
      t: candidate.t,
      n: candidate.n,
      o: candidate.o || null,
      ...(candidate.v !== undefined ? { v: candidate.v } : {}),
    };
  }
  return null;
}

function netMutations(mutations) {
  const created = mutations?.created || [];
  const spent = mutations?.spent || [];
  const spentSet = new Set(spent);
  const createdOutpoints = new Set(created.map((entry) => entry.outpoint));
  return {
    created: created.filter((entry) => !spentSet.has(entry.outpoint)),
    spent: spent.filter((outpoint) => !createdOutpoints.has(outpoint)),
    addresses: mutations?.addresses || [],
  };
}

// Match Core's unspendability test, not whether an address was decoded.
function isUnspendable(script) {
  const hex = script?.hex;
  return typeof hex === "string" && (hex.length > 20000 || /^6a/i.test(hex));
}

function processBlockTaint(block, options = {}) {
  const isSeedAddress = options.isSeedAddress || (() => false);
  const getOutpoint = options.getOutpoint || (() => undefined);
  const maxDegree = Number.isInteger(options.maxDegree) ? options.maxDegree : 0;

  const created = [];
  const spent = [];
  const addresses = [];
  const seenSpent = new Set();
  const live = new Map();
  const addressSeen = new Map();

  function rememberAddress(address, record, index) {
    if (!address) return;
    const candidate = addressRecord(record);
    if (options.compact) candidate.v = index;
    const existing = addressSeen.get(address);
    const merged = mergeAddressRecord(existing, candidate);
    if (!merged) return;
    addressSeen.set(address, merged);
  }

  function lookup(outpoint) {
    if (live.has(outpoint)) return live.get(outpoint);
    return getOutpoint(outpoint);
  }

  for (const tx of block.tx || []) {
    const txid = tx.txid || tx.hash;
    let winner = null;
    let minDegree = Infinity;
    let parent = null;
    let origin = null;

    for (const [i, vin] of (tx.vin || []).entries()) {
      if (vin.coinbase) continue;
      const spentOutpoint = outpointKey(vin.txid, vin.vout);
      const tainted = lookup(spentOutpoint);
      if (!tainted) continue;
      if (!seenSpent.has(spentOutpoint)) {
        seenSpent.add(spentOutpoint);
        spent.push(spentOutpoint);
        live.delete(spentOutpoint);
      }
      if (tainted.d < minDegree) {
        winner = i;
        minDegree = tainted.d;
        parent = tainted.a || null;
        origin = tainted.o || tainted.a || null;
      }
    }

    const taintedByInput = Number.isFinite(minDegree);
    const degree = taintedByInput ? minDegree + 1 : 0;
    if (maxDegree > 0 && degree > maxDegree) continue;
    let emitted = false;
    for (const [index, output] of (tx.vout || []).entries()) {
      if (options.compact && (output.unspendable || isUnspendable(output.scriptPubKey))) continue;
      const address = output.scriptPubKey?.address || null;
      if (!taintedByInput && !(address && isSeedAddress(address))) continue;
      const full = compactRecord({ degree, address, parent, txHash: txid,
        amount: output.value, origin: taintedByInput ? origin : address });
      const record = options.compact ? { d: degree, a: address, o: full.o } : full;
      const outpoint = outpointKey(txid, index);
      live.set(outpoint, record);
      created.push({ outpoint, record });
      rememberAddress(address, full, index);
      emitted = true;
    }
    if (emitted && taintedByInput && tx.vin.length > 1) options.onWinner?.(txid, winner);
  }

  for (const [address, record] of addressSeen) {
    addresses.push({ address, record });
  }

  return { created, spent, addresses };
}

class TaintStore {
  constructor() {
    this.outpoints = new Map();
    this.addresses = new Map();
  }

  get liveOutpoints() {
    return this.outpoints.size;
  }

  get taintedWallets() {
    return this.addresses.size;
  }

  getOutpoint(outpoint) {
    return this.outpoints.get(outpoint);
  }

  getAddress(address) {
    return this.addresses.get(address);
  }

  putOutpoint(outpoint, record) {
    this.outpoints.set(outpoint, record);
  }

  putAddress(address, record) {
    this.addresses.set(address, record);
  }

  applyMutations(mutations) {
    const operations = [];
    for (const outpoint of mutations.spent || []) {
      if (this.outpoints.delete(outpoint)) {
        operations.push({ type: "del", key: `u:${outpoint}` });
      }
    }
    for (const { outpoint, record } of mutations.created || []) {
      this.outpoints.set(outpoint, record);
      operations.push({ type: "put", key: `u:${outpoint}`, value: record });
    }
    for (const { address, record } of mutations.addresses || []) {
      const merged = mergeAddressRecord(this.addresses.get(address), record);
      if (!merged) continue;
      this.addresses.set(address, merged);
      operations.push({ type: "put", key: `a:${address}`, value: merged });
    }
    return operations;
  }

  async loadFrom(db) {
    for await (const [key, value] of db.iterator()) {
      if (key.startsWith("u:")) {
        this.outpoints.set(key.slice(2), value);
      } else if (key.startsWith("a:")) {
        this.addresses.set(key.slice(2), value);
      }
    }
  }
}

module.exports = {
  isUnspendable,
  processBlockTaint,
  mergeAddressRecord,
  compactRecord,
  netMutations,
  TaintStore,
};
