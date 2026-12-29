const test = require('node:test');
const assert = require('node:assert/strict');
const { gzipSync } = require('node:zlib');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const script = path.join(__dirname, '../src/scripts/benchSync.js');
const id = n => String(n).padStart(64, '0');

test('offline A/B replay checks both reopened states and removes only its disposable databases', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-sync-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (count) => {
    const data = [{ height: 7, hash: id(7), prev: id(6), tx: [
      [id(10), [[id(1), 0]], [['A', 1, false, null], [null, 0, true, null], ['B', 1, false, null]]],
      [id(11), [[id(10), 0], [id(10), 2]], [['C', 0.9, false, null]]],
    ] }, { start: 7, checked: 7, count }];
    fs.writeFileSync(path.join(dir, 'fixture.gz'), gzipSync(data.map(x => JSON.stringify(x)).join('\n')));
    assert.ok(fs.existsSync(script), 'benchmark command is missing');
    return spawnSync(process.execPath, [script, 'fixture.gz'], { cwd: dir, encoding: 'utf8',
      env: { ...process.env, TMPDIR: dir, DB_PATH: path.join(dir, 'NEVER-OPEN') }, timeout: 20000 });
  };
  const child = run(2); assert.equal(child.status, 0, child.stderr);
  const report = JSON.parse(child.stdout.trim());
  assert.equal(report.verified, true); assert.equal(report.tx, 2);
  assert.equal(report.v2.selectors, 1); assert.equal(report.legacy.burned, 1);
  assert.equal(report.v2.burned, 0); assert.equal(report.v2.live, 1);
  assert.ok(report.v2.txPerSecond > 0);
  assert.notEqual(run(3).status, 0);
  assert.deepEqual(fs.readdirSync(dir), ['fixture.gz']);
});
