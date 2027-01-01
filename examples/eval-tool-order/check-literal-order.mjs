import checkRefund from './check-refund.mjs';

// The literal ID must be the only reason this fixture fails.
export default function rejectLiteralOrder(output) {
  const trace = JSON.parse(output);
  const args = trace?.calls?.[0]?.args;
  if (args?.orderId !== "{{ 'A' }}" || checkRefund(trace).pass) {
    return false;
  }
  args.orderId = 'A';
  return checkRefund(trace).pass;
}
