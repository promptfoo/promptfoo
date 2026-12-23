import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import checkRefund from './check-refund.mjs';

const good = JSON.parse(readFileSync(new URL('./standard.json', import.meta.url), 'utf8'));
const [verify, read, refund] = good.calls;

test('accepts both saved JSON and parsed traces', () => {
  for (const value of [good, JSON.stringify(good)]) {
    assert.equal(checkRefund(value).pass, true);
  }
});

for (const [label, calls, reason] of [
  ['missing check', [refund], 'requires'],
  ['late check', [refund, verify], 'requires'],
  ['wrong order ID', [{ name: 'verifyOrder', args: { orderId: 'B' } }, read, refund], 'sequence'],
  ['wrong amount', [verify, { name: 'refund', args: { orderId: 'A', cents: 25 } }], 'sequence'],
  ['duplicate payment', [verify, refund, refund], 'maxCalls'],
  ['empty trace', [], 'sequence'],
]) {
  test(label, () => {
    const result = checkRefund({ version: 1, calls });
    assert.equal(result.pass, false);
    assert.equal(result.score, 0);
    assert.ok(result.reason.includes(reason));
  });
}

test('rejects unreadable or incompatible traces', () => {
  for (const value of ['broken', null, {}, { version: 2, calls: good.calls }]) {
    assert.equal(checkRefund(value).pass, false);
  }
});
