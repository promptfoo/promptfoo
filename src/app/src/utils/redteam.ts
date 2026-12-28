/** Format the attack success rate without a percentage sign. */
export function formatASRForDisplay(asr: number, fractionDigits = 2): string {
  return asr.toFixed(fractionDigits);
}
