const assert = require('assert');
const nameWidth = require('../lib/name-width');

function test(name, fn) {
  try {
    fn();
    console.log('ok - ' + name);
  } catch (error) {
    console.error('not ok - ' + name);
    console.error(error && error.stack || error);
    process.exitCode = 1;
  }
}

test('missing storage falls back to the original 130px column', () => {
  assert.strictEqual(nameWidth.readStoredNameWidth(null), 130);
  assert.strictEqual(nameWidth.readStoredNameWidth(''), 130);
  assert.strictEqual(nameWidth.readStoredNameWidth('wide'), 130);
});

test('drag width stays inside the min and the row limit', () => {
  assert.strictEqual(nameWidth.clampNameWidth(40, 400), 72);
  assert.strictEqual(nameWidth.clampNameWidth(500, 300), 300);
  assert.strictEqual(nameWidth.clampNameWidth(180.6, 400), 181);
  assert.strictEqual(nameWidth.clampNameWidth(180.4, 400), 180);
});

test('a wider name shifts time and status by the same amount', () => {
  const extra = 80;
  const timeLeft = nameWidth.TIME_LEFT + extra;
  const statusLeft = nameWidth.STATUS_LEFT + extra;
  assert.strictEqual(statusLeft - timeLeft, nameWidth.STATUS_LEFT - nameWidth.TIME_LEFT);
  assert.strictEqual(timeLeft, 330);
  assert.strictEqual(statusLeft, 580);
});

test('the name cannot be dragged into the action buttons', () => {
  const max = nameWidth.maxNameWidthForRow(942, 210);
  assert.ok(max > nameWidth.DEFAULT_NAME_WIDTH);
  const statusLeft = nameWidth.STATUS_LEFT + (max - nameWidth.DEFAULT_NAME_WIDTH);
  assert.ok(statusLeft + 96 <= 942 - 210 - 8);
  assert.strictEqual(nameWidth.maxNameWidthForRow(0, 210), 4000);
});
