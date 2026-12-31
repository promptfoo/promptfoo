// Mantle Standard USD per million tokens, from AWS Price List AmazonBedrock 20261222014703.
// https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrock/20261222014703/index.csv
const GEMMA_4_RATES = new Map([
  ['google.gemma-4-31b', { input: 0.14, output: 0.4 }],
  ['google.gemma-4-26b-a4b', { input: 0.13, output: 0.4 }],
  ['google.gemma-4-e2b', { input: 0.04, output: 0.08 }],
]);

export function isBedrockGemma4Model(model: string): boolean {
  return GEMMA_4_RATES.has(model);
}

// Each published SKU uses the same region and service tier factors for all three models.
const REGIONS = new Map([
  ['us-east-1', 1],
  ['us-east-2', 1],
  ['us-west-2', 1],
  ['us-gov-west-1', 1.2],
  ['eu-central-1', 1.2],
]);
const TIERS = new Map(Object.entries({ default: 1, standard: 1, priority: 1.75, flex: 0.5 }));

export function getGemma4MantleRates(model: string, region?: string, tier?: string | null) {
  const rates = GEMMA_4_RATES.get(model);
  const regional = REGIONS.get(region ?? '');
  const serviceTier = TIERS.get(tier ?? 'default');
  if (!rates || !regional || !serviceTier) {
    return null;
  }
  const perToken = (regional * serviceTier) / 1_000_000;
  return { input: rates.input * perToken, output: rates.output * perToken };
}
