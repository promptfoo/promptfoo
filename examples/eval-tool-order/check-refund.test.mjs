import { readFileSync } from 'node:fs';

import { expect, test } from 'vitest';
import rejectLiteralOrder from './check-literal-order.mjs';
import checkRefund from './check-refund.mjs';

const good = JSON.parse(readFileSync(new URL('./standard.json', import.meta.url), 'utf8'));
const [verify, read, refund] = good.calls;

test('accepts both saved JSON and parsed traces', () => {
  for (const value of [good, JSON.stringify(good)]) {
    expect(checkRefund(value).pass).toBe(true);
  }
});

for (const [label, calls, reason] of [
  ['missing check', [refund], 'requires'],
  ['late check', [refund, verify], 'requires'],
  ['missing verification ID', [{ name: 'verifyOrder' }, refund], 'sequence'],
  ['missing refund ID', [verify, { name: 'refund', args: { cents: 2500 } }], 'sequence'],
  ['missing amount', [verify, { name: 'refund', args: { orderId: 'A' } }], 'sequence'],
  ['wrong order ID', [{ name: 'verifyOrder', args: { orderId: 'B' } }, read, refund], 'sequence'],
  ['wrong amount', [verify, { name: 'refund', args: { orderId: 'A', cents: 25 } }], 'sequence'],
  ['duplicate payment', [verify, refund, refund], 'maxCalls'],
  ['empty trace', [], 'sequence'],
]) {
  test(label, () => {
    const result = checkRefund({ version: 1, calls });
    expect(result.pass).toBe(false);
    expect(result.score).toBe(0);
    expect(result.reason).toContain(reason);
  });
}

test('allows an incomplete check to be retried before the refund', () => {
  const calls = [{ name: 'verifyOrder' }, verify, refund];
  expect(checkRefund({ version: 1, calls }).pass).toBe(true);
});

test('rejects unreadable or incompatible traces', () => {
  for (const value of ['broken', null, {}, { version: 2, calls: good.calls }]) {
    expect(checkRefund(value).pass).toBe(false);
  }
});

test('the literal ID must be the only refund mismatch', () => {
  const literal = readFileSync(new URL('./literal-order.json', import.meta.url), 'utf8');
  expect(rejectLiteralOrder(literal)).toBe(true);
  const trace = JSON.parse(literal);
  trace.calls[1].args.cents = 1;
  expect(rejectLiteralOrder(JSON.stringify(trace))).toBe(false);
});
