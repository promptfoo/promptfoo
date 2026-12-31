import { safeParseTraceFileV1 } from 'agent-vcr';

function fail(reason) {
  return { pass: false, score: 0, reason };
}

export default function checkRefund(output) {
  let parsed;
  try {
    parsed = safeParseTraceFileV1(typeof output === 'string' ? JSON.parse(output) : output);
  } catch {
    return fail('Expected a JSON trace');
  }
  if (!parsed.success) {
    return fail('Expected a version 1 tool trace');
  }

  const { calls } = parsed.data;
  const refunds = calls.filter((call) => call.name === 'refund');
  if (refunds.length > 1) {
    return fail('maxCalls - multiple refunds were dispatched');
  }
  const [refund] = refunds;
  if (!refund || refund.args.orderId !== 'A' || refund.args.cents !== 2500) {
    return fail('sequence - expected refund(A, 2500)');
  }

  // Only a matching verification before the refund counts. Other attempts can be retried.
  const prior = calls.slice(0, calls.indexOf(refund));
  if (!prior.some((call) => call.name === 'verifyOrder' && call.args.orderId === 'A')) {
    return fail('sequence - refund requires a prior verifyOrder(A)');
  }
  return { pass: true, score: 1, reason: 'Refund sequence matched' };
}
