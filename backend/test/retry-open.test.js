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
