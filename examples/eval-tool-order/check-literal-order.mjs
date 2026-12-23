import checkRefund from './check-refund.mjs';

// Check both the literal argument and the verdict after prompt rendering.
export default function rejectLiteralOrder(output) {
  const trace = JSON.parse(output);
  const result = checkRefund(trace);
  return (
    trace.calls[0].args.orderId === "{{ 'A' }}" &&
    !result.pass &&
    result.reason.includes('sequence')
  );
}
