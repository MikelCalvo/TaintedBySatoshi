const test = require('node:test');
const assert = require('node:assert/strict');
const { checkAddressConnection, buildConnectionPath } = require('../src/services/bitcoinService');
const service = require('../src/services/dbService');

const seed = { d: 0, o: 'seed', p: null };
const pay = (d, p, t, o = 'seed') => ({ d, p, t, n: 1, o });
const a = pay(1, 'seed', 'first');
const b = pay(2, 'A', 'second');
const c = pay(3, 'B', 'third');
const database = rows => ({ async get(k) { return rows[k]; } });

for (const [label, parent] of [
  ['a parent improved after the actual spend', pay(1, 'seed', 'late')],
  ['a tied address now has another origin', pay(2, 'A', 'other', 'other-seed')],
  ['a missing grandparent', undefined], ['a cycle', pay(2, 'C', 'loop')],
  ['an addressless parent', pay(2, null, 'none')],
]) {
  test(`legacy paths never splice ${label}`, async () => {
    const db = database({ 'a:seed': seed, 'a:A': a, 'a:B': parent });
    assert.deepEqual(await buildConnectionPath(db, 'C', c), []);
  });
}

test('oversize paths keep their count without a walk, and storage faults propagate', async () => {
  const db = { async get() { throw new Error('IO failure'); } };
  assert.deepEqual(await buildConnectionPath(db, 'C', c, 2), []);
  await assert.rejects(buildConnectionPath(db, 'C', c), /IO failure/);
});

test('a reused address does not remove a hop: follow vin to the exact output', async t => {
  const rows = { 'a:seed': seed, 'a:A': a, 'a:C': { ...c, p: 'A', v: 0 }, 'i:second': 1 };
  const db = database(rows);
  t.mock.method(service, 'init', async () => db);
  const raw = (txid, address, vin) => ({ txid, confirmations: 7, vin,
    vout: [{ n: 0, value: 1, scriptPubKey: { address } }] });
  const input = txid => ({ txid, vout: 0 });
  const txs = {
    source: raw('source', 'seed', [{ coinbase: '00' }]),
    first: raw('first', 'A', [input('source')]),
    second: raw('second', 'A', [input('other'), input('first')]),
    third: raw('third', 'C', [input('second')]),
  };
  const rpc = { getAddressFromScript: s => s.address, async call(method, [id, verbose]) {
    assert.equal(method, 'getrawtransaction'); assert.equal(verbose, true); return txs[id];
  } };
  const result = await checkAddressConnection('C', { rpc });
  assert.deepEqual(result.connectionPath.map(e => e.hops), [1, 2, 3]);
  assert.equal(result.pathStatus, 'verified');
  assert.deepEqual(result.connectionPath.map(e => [e.from, e.to, e.txHash, e.vout, e.vin, e.prevTxHash, e.prevVout]), [
    ['seed', 'A', 'first', 0, 0, 'source', 0], ['A', 'A', 'second', 0, 1, 'first', 0],
    ['A', 'C', 'third', 0, 0, 'second', 0],
  ]);
  async function unavailable() {
    const r = await checkAddressConnection('C', { rpc });
    assert.equal(r.pathStatus, 'unavailable'); assert.equal(r.degree, 3);
    assert.deepEqual(r.connectionPath, []); assert.deepEqual(r.transactions, []);
  }
  delete rows['i:second']; await unavailable();
  rows['i:second'] = 1; txs.first.confirmations = -1; await unavailable();
  txs.first.confirmations = 2; txs.first.vin[0].vout = 2; await unavailable();
  txs.first.vin[0].vout = 0; txs.source.vout[0].scriptPubKey.address = 'wrong'; await unavailable();
  rpc.call = async () => { throw new Error('Core offline'); }; await unavailable();
});

test('missing historical evidence never fabricates a path or loses the count', async t => {
  t.mock.method(service, 'init', async () => database({ 'a:child': c, 'a:B': a, 'a:seed': seed }));
  const r = await checkAddressConnection('child');
  assert.equal(r.degree, 3); assert.equal(r.pathStatus, 'unavailable');
  assert.deepEqual(r.connectionPath, []); assert.deepEqual(r.transactions, []);
});

test('selector failure preserves the known degree, without publishing an unverified path', async t => {
  const { query } = multiInput(t, async () => { throw Object.assign(new Error('read failed'), { code: 'EIO' }); });
  const result = await query();
  assert.equal(result.degree, 1);
  assert.equal(result.pathStatus, 'unavailable');
  assert.deepEqual(result.connectionPath, []);
});

function multiInput(t, selector) {
  const record = { d: 1, n: 1, o: 'seed', t: 'payment', v: 0 };
  const db = { async get(key) {
    if (key === 'a:recipient') return record;
    if (key === 'i:payment') return selector();
    throw new Error('unexpected key');
  } };
  t.mock.method(service, 'init', async () => db);
  const rpc = {
    async call(method, [id]) {
      const address = id === 'payment' ? 'recipient' : 'seed';
      return { txid: id, confirmations: 1, vin: [{ txid: 'clean', vout: 0 }, { txid: 'source', vout: 0 }],
        vout: [{ n: 0, value: 1, scriptPubKey: { address } }] };
    },
    getAddressFromScript(s) { return s.address; },
  };
  return { query: signal => checkAddressConnection('recipient', { rpc, signal }) };
}

test('an aborted selector releases both verification slots without waiting for native I/O', async t => {
  const held = [];
  const controller = new AbortController();
  const { query } = multiInput(t, () => held.length >= 2 ? 1 : new Promise((resolve, reject) => held.push({ resolve, reject })));
  const pending = Promise.all([query(controller.signal), query(controller.signal)]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(held.length, 2);
  assert.equal((await query()).pathStatus, 'unavailable');
  controller.abort();
  try {
    const results = await Promise.race([pending, new Promise(resolve => setImmediate(() => resolve(null)))]);
    assert.ok(results, 'selector was still blocking the request');
    for (const result of results) {
      assert.equal(result.pathStatus, 'unavailable'); assert.equal(result.degree, 1);
    }
    assert.equal((await query()).pathStatus, 'verified');
  } finally {
    held[0].resolve(1); held[1].reject(new Error('late I/O failure')); await pending.catch(() => {});
  }
});

test('legacy summary I/O failure and timeout preserve the published degree, primary errors still fail', async t => {
  let behavior = 'error';
  const blocked = Promise.withResolvers();
  const db = { async get(key) {
    if (key === 'a:child' && behavior !== 'primary') return c;
    if (behavior === 'stall') return blocked.promise;
    throw Object.assign(new Error('legacy read failed'), { code: 'EIO' });
  } };
  t.mock.method(service, 'init', async () => db);
  const failed = await checkAddressConnection('child');
  assert.equal(failed.degree, 3); assert.equal(failed.pathStatus, 'unavailable');
  behavior = 'stall';
  const ctrl = new AbortController();
  const result = checkAddressConnection('child', { signal: ctrl.signal });
  await new Promise(resolve => setImmediate(resolve)); ctrl.abort();
  try {
    const stopped = await Promise.race([result, new Promise(resolve => setImmediate(() => resolve(null)))]);
    assert.equal(stopped?.degree, 3); assert.equal(stopped?.pathStatus, 'unavailable');
  } finally { blocked.resolve(undefined); }
  behavior = 'primary';
  await assert.rejects(checkAddressConnection('child'), { code: 'EIO' });
});
