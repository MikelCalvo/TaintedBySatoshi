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
    return await optionalPath(signal, stop => walk(db, address, record, rpc || require('./bitcoinRPC'), stop));
  } finally {
    active--;
  }
}

async function optionalPath(signal, resolvePath) {
  const deadline = AbortSignal.timeout(8000);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  if (stop.aborted) return [];
  let onAbort;
  try {
    const aborted = new Promise(resolve => {
      onAbort = () => resolve([]);
      stop.addEventListener('abort', onAbort, { once: true });
    });
    // Native reads cannot be cancelled. Race the whole walk and consume any
    // late rejection. A missing path does not invalidate the address minimum.
    return await Promise.race([resolvePath(stop), aborted]);
  } catch {
    return [];
  } finally {
    stop.removeEventListener('abort', onAbort);
  }
}

// Leave room for a healthy request after a timeout, without piling up an
// unlimited number of detached native reads on a stalled filesystem.
let reading = 0;
async function readSelector(db, id) {
  if (reading >= 2 * MAX_REQUESTS) return undefined;
  reading++;
  try {
    return await db.get(`i:${id}`);
  } finally {
    reading--;
  }
}

async function walk(db, address, record, core, stop) {
  const visited = new Set();
  const reversed = [];
  let id = record.t;
  let index = record.v;
  for (let d = record.d; d >= 0; d--) {
    if (stop.aborted || visited.has(id) || !Number.isSafeInteger(index) || index < 0) return [];
    visited.add(id);
    const tx = await core.call('getrawtransaction', [id, true], core.client, stop);
    if (stop.aborted || tx?.txid !== id || !Number.isInteger(tx.confirmations) || tx.confirmations < 1) return [];
    const output = tx.vout?.[index];
    if (output?.n !== index || !Number.isFinite(output.value)) return [];
    const to = core.getAddressFromScript(output.scriptPubKey) || null;
    if (!reversed.length && (to !== address || output.value !== record.n)) return [];
    if (reversed.length) reversed.at(-1).from = to;
    if (d === 0) return to === record.o ? reversed.reverse() : [];
    if (!tx.vin?.length) return [];
    const vin = tx.vin.length === 1 ? 0 : await readSelector(db, id);
    if (stop.aborted || !Number.isSafeInteger(vin) || vin < 0 || vin >= tx.vin.length) return [];
    const prev = tx.vin[vin];
    if (!prev?.txid) return [];
    reversed.push({ to, hops: d, txHash: id, vout: index, amount: output.value,
      vin, prevTxHash: prev.txid, prevVout: prev.vout });
    id = prev.txid;
    index = prev.vout;
  }
  return [];
}

module.exports = { verifySpendPath, optionalPath };
