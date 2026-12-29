const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { selectDatabase } = require('../src/services/windowSync');

function setup(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tbs-activation-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const target = path.join(tmp, 'window-v2');
  return { tmp, target, env: { SYNC_ENGINE: 'window-v2', TBS_V2_PATH: target,
    DB_PATH: path.join(tmp, 'original'), ANALYTICS_DB_PATH: path.join(tmp, 'analytics') } };
}

test('isolated engine refuses an unrelated or invalid sentinel before opening', t => {
  const { target, env } = setup(t);
  fs.mkdirSync(target); const marker = path.join(target, 'TBS-V2');
  fs.writeFileSync(marker, 'unrelated');
  assert.throws(() => selectDatabase(env), /marker/);
  fs.unlinkSync(marker); fs.symlinkSync('unrelated', marker);
  assert.throws(() => selectDatabase(env), /marker/);
});

test('analytics and pilot cannot share or nest their databases', t => {
  const { env, target } = setup(t);
  for (const other of [target, path.join(target, 'analytics'), path.dirname(target)]) {
    assert.throws(() => selectDatabase({ ...env, ANALYTICS_DB_PATH: other }), /isolated/);
  }
});

test('starting the pilot never enables analytics in the original environment', t => {
  const { tmp, env } = setup(t);
  const modulePath = require.resolve('../src/services/analyticsService');
  const child = spawnSync(process.execPath, ['-e', `console.log(require(${JSON.stringify(modulePath)}).config.enabled)`],
    { cwd: tmp, env: { ...env, ANALYTICS_ENABLED: 'true', DOTENV_CONFIG_QUIET: 'true' }, encoding: 'utf8' });
  assert.equal(child.status, 0); assert.equal(child.stdout.trim(), 'false');
});

test('Core initial download rejects startup instead of terminating HTTP', async t => {
  process.env.BITCOIN_RPC_USER = process.env.BITCOIN_RPC_PASS = 'offline';
  const rpc = require('../src/services/bitcoinRPC');
  const exit = t.mock.method(process, 'exit', () => { throw new Error('forced exit'); });
  t.mock.method(require('axios'), 'post', async () => ({ data: { result: {
    chain: 'main', initialblockdownload: true, headers: 5, blocks: 1, verificationprogress: 0.1, size_on_disk: 1,
  } } }));
  await assert.rejects(rpc.testConnection(), /initial block download/i);
  assert.equal(exit.mock.callCount(), 0);
});

test('legacy refuses a marked pilot directory before LevelDB can recover the WAL', t => {
  const { target } = setup(t);
  fs.mkdirSync(target); fs.writeFileSync(path.join(target, 'TBS-V2'), 'window-v2\n');
  assert.throws(() => selectDatabase({ DB_PATH: target }), /engine/);
});

test('pilot cannot start seed extraction with a non-mainnet RPC', async t => {
  process.env.BITCOIN_RPC_USER = process.env.BITCOIN_RPC_PASS = 'offline';
  const prior = process.env.SYNC_ENGINE;
  const rpc = require('../src/services/bitcoinRPC');
  process.env.SYNC_ENGINE = 'window-v2';
  t.after(() => { if (prior === undefined) delete process.env.SYNC_ENGINE; else process.env.SYNC_ENGINE = prior; });
  t.mock.method(require('axios'), 'post', async () => ({ data: { result: {
    chain: 'regtest', initialblockdownload: false, headers: 5, blocks: 5, verificationprogress: 1, size_on_disk: 1,
  } } }));
  await assert.rejects(rpc.testConnection(), /mainnet/i);
});
