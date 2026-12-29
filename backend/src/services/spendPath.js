// One output index per winning address and a vin selector for multi-input
// transactions. Never infer a selector from another payment to the same address.
const MAX_HOPS = 48;
const MAX_REQUESTS = 2;
let active = 0;

async function verifySpendPath(db, address, record, { rpc, signal } = {}) {
  if (active >= MAX_REQUESTS || !Number.isSafeInteger(record.d) || record.d < 1 ||
      record.d > MAX_HOPS || !record.o || !record.t) return [];
  active++;
  try {
    const core = rpc || require('./bitcoinRPC');
    const deadline = AbortSignal.timeout(8000);
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const visited = new Set();
    const reversed = [];
    let id = record.t;
    let index = record.v;
    for (let d = record.d; d >= 0; d--) {
      if (stop.aborted || visited.has(id) || !Number.isSafeInteger(index) || index < 0) return [];
      visited.add(id);
      let tx;
      try {
        tx = await core.call('getrawtransaction', [id, true], core.client, stop);
      } catch {
        // Missing txindex, a transient RPC failure or budget expiry does not
        // invalidate the published hop count. Never fall back to another path.
        return [];
      }
      if (stop.aborted || tx?.txid !== id || !Number.isInteger(tx.confirmations) || tx.confirmations < 1) return [];
      const output = tx.vout?.[index];
      if (output?.n !== index || !Number.isFinite(output.value)) return [];
      const to = core.getAddressFromScript(output.scriptPubKey) || null;
      if (!reversed.length && (to !== address || output.value !== record.n)) return [];
      if (reversed.length) reversed.at(-1).from = to;
      if (d === 0) return to === record.o ? reversed.reverse() : [];
      if (!tx.vin?.length) return [];
      const vin = tx.vin.length === 1 ? 0 : await db.get(`i:${id}`);
      if (!Number.isSafeInteger(vin) || vin < 0 || vin >= tx.vin.length) return [];
      const prev = tx.vin[vin];
      if (!prev?.txid) return [];
      reversed.push({ to, hops: d, txHash: id, vout: index, amount: output.value,
        vin, prevTxHash: prev.txid, prevVout: prev.vout });
      id = prev.txid;
      index = prev.vout;
    }
    return [];
  } finally {
    active--;
  }
}

module.exports = { verifySpendPath };
