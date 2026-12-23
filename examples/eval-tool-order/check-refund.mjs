import { assertTrace, safeParseTraceFileV1 } from 'agent-vcr';

export default function checkRefund(output) {
  let parsed;
  try {
    parsed = safeParseTraceFileV1(typeof output === 'string' ? JSON.parse(output) : output);
  } catch {
    return { pass: false, score: 0, reason: 'Expected a JSON trace' };
  }
  if (!parsed.success) {
    return { pass: false, score: 0, reason: 'Expected a version 1 tool trace' };
  }

  const { calls } = parsed.data;
  const failures = [
    ...assertTrace(calls, {
      sequence: [
        { name: 'verifyOrder', args: { orderId: 'A' } },
        { name: 'refund', args: { orderId: 'A', cents: 2500 } },
      ],
      requires: [['refund', 'verifyOrder']],
    }),
    ...assertTrace(
      calls.filter((call) => call.name === 'refund'),
      { maxCalls: 1 },
    ),
  ];
  const pass = failures.length === 0;
  // Report the failed check without copying possibly sensitive arguments into the report.
  const hints = {
    sequence: 'expected verifyOrder(A) before refund(A, 2500)',
    requires: 'a refund was dispatched before verification',
    maxCalls: 'multiple refunds were dispatched',
  };
  return {
    pass,
    score: Number(pass),
    reason: pass
      ? 'Refund sequence matched'
      : failures.map((f) => f.kind + ' - ' + hints[f.kind]).join('. '),
  };
}
