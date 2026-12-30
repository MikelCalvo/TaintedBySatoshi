const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const page = fs.readFileSync(path.join(__dirname, '../src/pages/address/[address].js'), 'utf8');

test('the address view distinguishes spend evidence, legacy summaries and gaps', () => {
  assert.ok(!page.includes('Shortest hop path'));
  for (const copy of ['Verified spend path', 'Address summary', 'Path unavailable', 'pathStatus', 'prevVout']) {
    assert.ok(page.includes(copy), copy);
  }
});

test('the address result and request lifetime belong to one route', () => {
  assert.match(page, /<AddressResult key=\{address\}/);
  assert.match(page, /return \(\) => controller\.abort\(\)/);
});
