// The table and its cells use the same locale and precision.
export const formatWholeNumber = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 0,
}).format;

const preciseMs = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });

export function formatExactMs(ms: number): string {
  return `${preciseMs.format(ms)} ms`;
}

function costFormatter(minimumFractionDigits: number) {
  const standard = new Intl.NumberFormat(undefined, {
    minimumFractionDigits,
    maximumFractionDigits: 2,
  });
  const small = new Intl.NumberFormat(undefined, {
    minimumFractionDigits,
    maximumFractionDigits: 4,
  });
  return (cost: number) => (cost >= 1 ? standard : small).format(cost);
}

export const formatTotalCost = costFormatter(2);
export const formatAverageCost = costFormatter(1);
