import { describe, expect, it } from 'vitest';
import {
  calculateBedrockCost,
  calculateBedrockInvokeModelCost,
} from '../../../src/providers/bedrock/pricing';

const large = 'mistral.mistral-large-3-675b-instruct';
const safeguard = 'openai.gpt-oss-safeguard-20b';

describe.each([
  ['Converse', calculateBedrockCost],
  ['InvokeModel', calculateBedrockInvokeModelCost],
] as const)('%s', (_route, cost) => {
  it.each([
    ['meta.llama3-8b-instruct-v1:0', 'sa-east-1', 0.5, 1.01],
    ['meta.llama3-70b-instruct-v1:0', 'us-gov-west-1', 2.65, 3.5],
    ['mistral.devstral-2-123b', 'ap-southeast-2', 0.41, 2.06],
    ['mistral.magistral-small-2509', 'eu-west-2', 0.78, 2.33],
    ['mistral.ministral-3-14b-instruct', 'ap-south-1', 0.24, 0.24],
    ['mistral.ministral-3-8b-instruct', 'us-east-2', 0.15, 0.15],
    ['mistral.ministral-3-3b-instruct', 'eu-south-1', 0.12, 0.12],
    ['mistral.voxtral-mini-3b-2507', 'us-west-2', 0.04, 0.04],
    ['mistral.voxtral-small-24b-2507', 'ap-northeast-1', 0.12, 0.36],
    [large, 'us-east-1', 0.5, 1.5],
    [large, 'ap-south-1', 0.59, 1.76],
    [safeguard, 'us-east-1', 0.07, 0.2],
    ['openai.gpt-oss-safeguard-120b', 'ap-south-1', 0.18, 0.71],
  ] as const)('uses the standard %s meters in %s', (model, region, input, output) => {
    expect(cost(model, 1_000_000, 0, 0, 0, region)).toBeCloseTo(input, 12);
    expect(cost(model, 0, 1_000_000, 0, 0, region)).toBeCloseTo(output, 12);
  });

  it('requires a direct ID and verified region and token counts', () => {
    for (const id of [`us.${large}`, `${large}-preview`, `${safeguard}-preview`]) {
      expect(cost(id, 100, 20, 0, 0, 'us-east-1')).toBeUndefined();
    }
    for (const region of [undefined, 'eu-west-1', 'constructor']) {
      expect(cost(large, 100, 20, 0, 0, region)).toBeUndefined();
    }
    for (const count of [undefined, NaN, 0.1, -1, Infinity, Number.MAX_SAFE_INTEGER]) {
      expect(cost(large, 100, count, 0, 0, 'us-east-1')).toBeUndefined();
    }
    expect(cost(large, 100, 20, 1, 0, 'us-east-1')).toBeUndefined();
    expect(cost(safeguard, 100, 20, 0, 1, 'us-east-1')).toBeUndefined();
  });
});

it('does not apply generic service tier multipliers to standard rates', () => {
  for (const type of ['flex', 'priority', 'reserved'] as const) {
    expect(calculateBedrockCost(large, 100, 20, 0, 0, 'us-east-1', { type })).toBeUndefined();
    expect(
      calculateBedrockInvokeModelCost(large, 100, 20, 0, 0, 'us-east-1', 0, { type }),
    ).toBeUndefined();
  }
});

it('preserves older Mistral Large and base GPT OSS estimates', () => {
  expect(
    calculateBedrockCost('mistral.mistral-large-2402-v1:0', 1e6, 1e6, 0, 0, 'us-east-1'),
  ).toBeCloseTo(16);
  expect(calculateBedrockCost('openai.gpt-oss-20b-1:0', 0, 1e6, 0, 0, 'us-east-1')).toBeCloseTo(
    0.3,
  );
});
