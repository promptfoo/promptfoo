// Mantle Standard USD per million tokens, from AWS Price List AmazonBedrock 20261222014703.
// https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrock/current/index.csv
const GEMMA_4_RATES = new Map([
  ['google.gemma-4-31b', { input: 0.14, output: 0.4 }],
  ['google.gemma-4-26b-a4b', { input: 0.13, output: 0.4 }],
  ['google.gemma-4-e2b', { input: 0.04, output: 0.08 }],
]);

export function isBedrockGemma4Model(model: string): boolean {
  return GEMMA_4_RATES.has(model);
}

export function getGemma4MantleRates(model: string, region?: string, tier?: string | null) {
  const rates = GEMMA_4_RATES.get(model);
  if (
    !rates ||
    !['us-east-1', 'us-east-2', 'us-west-2', 'us-gov-west-1', 'eu-central-1'].includes(region ?? '')
  ) {
    return null;
  }
  if (!['default', 'standard', 'priority', 'flex'].includes(tier ?? 'default')) {
    return null;
  }
  // The published SKUs share these multipliers across all three models.
  const regional = region === 'us-gov-west-1' || region === 'eu-central-1' ? 1.2 : 1;
  const serviceTier = tier === 'priority' ? 1.75 : tier === 'flex' ? 0.5 : 1;
  const perToken = (regional * serviceTier) / 1_000_000;
  return { input: rates.input * perToken, output: rates.output * perToken };
}
