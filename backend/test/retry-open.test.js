const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseService } = require('../src/services/dbService');

test('a synchronous mount failure is shared once, not cached forever', async () => {
  let attempts = 0;
  const db = { status: 'open' };
  const service = new DatabaseService({
    ensureDirectory() {
      if (++attempts === 1) throw new Error('EHOSTDOWN');
    },
    createDatabase: () => db,
    logger: { info() {} },
  });
  const first = await Promise.allSettled([service.init(), service.init()]);
  assert.ok(first.every(r => r.reason?.message === 'EHOSTDOWN'));
  assert.equal(attempts, 1);
  assert.equal(await service.init(), db);
  assert.equal(attempts, 2);
});

test('boot retries a transient open failure once per delay, not a policy refusal, and shutdown cancels it', async t => {
  const fs = require('node:fs');
  const moduleName = '../src/services/startupRetry.js';
  assert.ok(fs.existsSync(require('node:path').resolve(__dirname, moduleName)), 'no startup retry handler');
  const { startWithRetry } = require(moduleName);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  let calls = 0, events = 0;
  const logger = { error() { events++; } };
  const unavailable = () => { throw Object.assign(new Error('down'), { code: 'EHOSTDOWN' }); };
  const cancel = startWithRetry(async () => { if (++calls < 2) unavailable(); }, logger);
  await settle(); assert.equal(calls, 1); assert.equal(events, 1);
  t.mock.timers.tick(29999); await settle(); assert.equal(calls, 1);
  t.mock.timers.tick(1); await settle(); assert.equal(calls, 2);
  t.mock.timers.tick(30000); await settle(); assert.equal(calls, 2); cancel();
  const stop = startWithRetry(async () => { calls++; unavailable(); }, logger);
  await settle(); stop(); t.mock.timers.tick(30000); await settle(); assert.equal(calls, 3);
  startWithRetry(async () => { calls++; throw new Error('incompatible seed policy'); }, logger);
  await settle(); t.mock.timers.tick(30000); await settle(); assert.equal(calls, 4);
});

test('native IO during LevelDB open gets one bounded retry; locks and corruption fail closed', async t => {
  const { startWithRetry } = require('../src/services/startupRetry');
  const { setImmediate: tick } = require('node:timers/promises');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [code, expected] of [['LEVEL_IO_ERROR', 2], ['LEVEL_LOCKED', 1], ['LEVEL_CORRUPTION', 1], [undefined, 1]]) {
    let attempts = 0;
    const stop = startWithRetry(async () => {
      attempts++;
      const cause = Object.assign(new Error('native open failure'), { code });
      throw Object.assign(new Error('Database failed to open', { cause }), { code: 'LEVEL_DATABASE_NOT_OPEN' });
    }, { error() {} });
    await tick();
    t.mock.timers.tick(29999); await tick(); assert.equal(attempts, 1);
    t.mock.timers.tick(1); await tick(); assert.equal(attempts, expected);
    t.mock.timers.tick(60000); await tick(); assert.equal(attempts, expected);
    await stop();
  }
});
