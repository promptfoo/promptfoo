import { describe, expect, it } from 'vitest';
import {
  calculateBedrockCost,
  calculateBedrockInvokeModelCost,
} from '../../../src/providers/bedrock/pricing';

describe('Bedrock Converse GPT-5.6 and GPT-6 profile pricing', () => {
  it.each([
    // Converse has no creation timestamp, so Sol uses the post-promotion rates.
    ['us.openai.gpt-5.6-sol', 5.5, 0.55, 6.875, 33],
    ['us.openai.gpt-5.6-terra', 2.2, 0.22, 2.75, 13.2],
    ['us.openai.gpt-5.6-luna', 0.22, 0.022, 0.275, 1.32],
    ['global.openai.gpt-5.6-sol', 5, 0.5, 6.25, 30],
    ['global.openai.gpt-5.6-terra', 2, 0.2, 2.5, 12],
    ['global.openai.gpt-5.6-luna', 0.2, 0.02, 0.25, 1.2],
    ['us.openai.gpt-6-luna', 0.11, 0.011, 0.1375, 0.55],
    ['global.openai.gpt-6-luna', 0.1, 0.01, 0.125, 0.5],
    ['us.openai.gpt-6.3-astra', 8.8, 0.44, 11, 44],
    ['global.openai.gpt-6.3-astra', 8, 0.4, 10, 40],
    ['us.openai.gpt-6.2-astra', 8.8, 0.44, 11, 44],
    ['global.openai.gpt-6.2-sol', 2, 0.1, 2.5, 10],
    ['us.openai.gpt-6.2-cyber', 44, 2.2, 55, 220],
    ['global.openai.gpt-6.2-cyber', 40, 2, 50, 200],
    ['us.openai.gpt-6.1-sol', 2.2, 0.11, 2.75, 11],
    [
      'arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.openai.gpt-6.1-sol',
      2,
      0.1,
      2.5,
      10,
    ],
    ['us.openai.gpt-6.1-terra', 1.1, 0.055, 1.375, 5.5],
    ['global.openai.gpt-6.1-terra', 1, 0.05, 1.25, 5],
    ['us.openai.gpt-6-sol', 2.2, 0.22, 2.75, 11],
    ['global.openai.gpt-6-sol', 2, 0.2, 2.5, 10],
    ['us.openai.gpt-daybreak-blue-6-sol', 2.2, 0.22, 2.75, 11],
    ['global.openai.gpt-daybreak-blue-6-luna', 0.1, 0.01, 0.125, 0.5],
    ['us.openai.gpt-6-astra', 11, 1.1, 13.75, 55],
    [
      'arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.openai.gpt-6-astra',
      10,
      1,
      12.5,
      50,
    ],
  ] as const)(
    'prices every token in %s at the published context tier',
    (model, input, read, write, output) => {
      const shortInputCost = (271_500 * input + 200 * read + 300 * write) / 1e6;
      for (const id of model.startsWith('arn:')
        ? [model]
        : [model, `arn:aws:bedrock:us-east-1:123456789012:inference-profile/${model}`]) {
        expect(calculateBedrockCost(id, 271_500, 100, 200, 300, 'us-east-1')).toBeCloseTo(
          shortInputCost + (100 * output) / 1e6,
          12,
        );
        expect(calculateBedrockCost(id, 271_501, 100, 200, 300, 'us-east-1')).toBeCloseTo(
          2 * (shortInputCost + input / 1e6) + (100 * 1.5 * output) / 1e6,
          12,
        );
      }
    },
  );

  it.each([
    'openai.gpt-5.6-sol',
    'openai.gpt-6-luna',
    'eu.openai.gpt-6-luna',
    'us.openai.gpt-6.1-sol-future',
    'us.openai.gpt-6.99-fakemodel',
    'us.openai.gpt-daybreak-blue-6-astra',
    'eu.openai.gpt-6.1-terra',
    'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/us.openai.gpt-6-luna',
  ])('leaves unsupported profile %s unpriced', (model) => {
    expect(calculateBedrockCost(model, 1000, 100, 0, 0, 'us-east-1')).toBeUndefined();
  });

  const usLuna = 'us.openai.gpt-6-luna';
  const globalLuna = 'global.openai.gpt-6-luna';
  const solArn = 'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.openai.gpt-5.6-sol';
  const profileArn = `arn:aws:bedrock:us-east-1:123456789012:inference-profile/${usLuna}`;

  it.each([
    ['us.openai.gpt-5.6-sol', 'eu-central-1'],
    ['global.openai.gpt-5.6-sol', 'mx-central-1'],
    [solArn, 'us-west-2'],
    [usLuna, undefined],
    [usLuna, 'eu-west-1'],
    [profileArn, 'us-west-2'],
    [profileArn.replace('gpt-6', 'gpt-daybreak-blue-6'), 'us-west-2'],
    [globalLuna, 'cn-north-1'],
    [globalLuna, 'us-gov-east-1'],
    [globalLuna, 'invalid-region'],
    ['global.openai.gpt-daybreak-blue-6-sol', 'me-south-1'],
    ['global.openai.gpt-daybreak-blue-6-luna', 'ap-east-1'],
    ['global.openai.gpt-6.3-astra', 'me-south-1'],
    ['global.openai.gpt-6.3-astra', 'ap-east-1'],
  ] as const)('leaves an incompatible billing route unpriced: %s / %s', (model, region) => {
    expect(calculateBedrockCost(model, 1000, 100, 0, 0, region)).toBeUndefined();
  });

  it('can use the ARN region or a commercial global source region', () => {
    expect(calculateBedrockCost(solArn, 1000, 100)).toBeCloseTo(0.0088, 12);
    expect(
      calculateBedrockCost('global.openai.gpt-5.6-sol', 1000, 100, 0, 0, 'me-south-1'),
    ).toBeCloseTo(0.008, 12);
    expect(calculateBedrockCost(profileArn, 1000, 100)).toBeCloseTo(0.000165, 12);
    expect(calculateBedrockCost(globalLuna, 1000, 100, 0, 0, 'eu-west-1')).toBeCloseTo(0.00015, 12);
  });

  it.each([
    [undefined, 100, 0, 0],
    [1000, undefined, 0, 0],
    [-1, 100, 0, 0],
    [1000, NaN, 0, 0],
    [1000, 100, -1, 0],
    [1000, 100, 0, 0.5],
    [Number.MAX_SAFE_INTEGER, 100, 1, 0],
  ])('leaves invalid or missing usage unpriced: %s, %s, %s, %s', (input, output, read, write) => {
    expect(calculateBedrockCost(usLuna, input, output, read, write, 'us-east-1')).toBeUndefined();
  });

  it.each(['priority', 'flex', 'reserved'] as const)('does not guess %s pricing', (type) => {
    // AWS publishes only Standard meters for these profiles.
    for (const model of [
      usLuna,
      'us.openai.gpt-6.1-terra',
      'global.openai.gpt-6-sol',
      'us.openai.gpt-6-astra',
    ]) {
      expect(calculateBedrockCost(model, 1000, 100, 0, 0, 'us-east-1', { type })).toBeUndefined();
    }
  });

  it('does not price unpublished one-hour cache writes', () => {
    expect(
      calculateBedrockCost(usLuna, 1000, 100, 0, 100, 'us-east-1', undefined, 100),
    ).toBeUndefined();
  });
});

it.each([NaN, Infinity, -1, 0.5])('leaves invalid Nova cache meters unpriced (%s)', (count) => {
  const model = 'global.amazon.nova-2-lite-v1:0';
  expect(calculateBedrockCost(model, 1000, 500, count, 0)).toBeUndefined();
  expect(calculateBedrockInvokeModelCost(model, 1000, 500, 0, count)).toBeUndefined();
});

it('leaves unsupported Nova cache durations unpriced', () => {
  expect(
    calculateBedrockInvokeModelCost(
      'global.amazon.nova-2-lite-v1:0',
      1000,
      500,
      0,
      100,
      'us-east-1',
      100,
    ),
  ).toBeUndefined();
});

it('does not apply Converse-only GPT-5.6 prices to InvokeModel', () => {
  expect(
    calculateBedrockInvokeModelCost('us.openai.gpt-5.6-sol', 1000, 500, 0, 0, 'us-east-1'),
  ).toBeUndefined();
});

describe('Bedrock GovCloud OpenAI inference profiles', () => {
  it('requires the source region to match an inference profile ARN', () => {
    const id = 'us-gov.openai.gpt-5.6-terra';
    const arn = `arn:aws-us-gov:bedrock:us-gov-east-1:123456789012:inference-profile/${id}`;
    expect(calculateBedrockCost(id, 1000, 0)).toBeCloseTo(0.0027, 8);
    expect(calculateBedrockCost(arn, 1000, 0, 0, 0, 'us-gov-west-1')).toBeUndefined();
  });

  it.each([
    ['us-gov.openai.gpt-5.6-terra', 2.7, 16.2],
    [
      'arn:aws-us-gov:bedrock:us-gov-east-1:123456789012:inference-profile/us-gov.openai.gpt-5.6-luna',
      0.27,
      1.62,
    ],
  ] as const)(
    'prices the exact %s profile at the inclusive short-context boundary',
    (model, input, output) => {
      const expectedInput = (271_500 * input + 200 * input * 0.1 + 300 * input * 1.25) / 1e6;
      expect(calculateBedrockCost(model, 271_500, 1000, 200, 300, 'us-gov-east-1')).toBeCloseTo(
        expectedInput + (1000 * output) / 1e6,
        10,
      );
      expect(calculateBedrockCost(model, 271_501, 1000, 200, 300, 'us-gov-east-1')).toBeCloseTo(
        2 * (expectedInput + input / 1e6) + (1500 * output) / 1e6,
        10,
      );
      expect(calculateBedrockCost(model, 1000, 100, 0, 0, 'us-east-1')).toBeUndefined();
      expect(
        calculateBedrockCost(model, 1000, 100, 0, 0, 'us-gov-east-1', { type: 'flex' }),
      ).toBeUndefined();
    },
  );
});

it.each(['global.anthropic.claude-sonnet-5-5', 'anthropic.claude-sonnet-5-5'])(
  'prices Sonnet 5.5 at $2/$10 for %s, with the regional premium off global',
  (model) => {
    // AWS price list (us-east-1, 2026-10-08): global $2 in / $10 out / $0.10 cache read /
    // $2.50 cache write; regional 1.1x. Also guards the first-match `includes()` lookup:
    // Sonnet 5's row must not win for `anthropic.claude-sonnet-5-5`.
    // 1000*2 + 200*0.1 + 100*2.5 + 500*10 = 7,270 per 1e6
    const expected = 0.00727 * (model.startsWith('global.') ? 1 : 1.1);
    expect(calculateBedrockCost(model, 1000, 500, 200, 100)).toBeCloseTo(expected, 8);
    expect(calculateBedrockInvokeModelCost(model, 1000, 500, 200, 100)).toBeCloseTo(expected, 8);
  },
);

it.each([
  'anthropic.claude-fable-5-2',
  'global.anthropic.claude-fable-5-2',
  'us.anthropic.claude-fable-5-2',
  'global.anthropic.claude-mythos-5-2',
  'us.anthropic.claude-mythos-5-2',
])('prices 5.2 at $8/$40 with 0.025x cache reads for %s', (model) => {
  // Fable 5's `anthropic.claude-fable-5` row must not win for the 5.2 point release.
  // 1000*8 + 200*0.2 + 100*10 + 500*40 = 29,040 per 1e6
  const expected = 0.02904 * (model.startsWith('global.') ? 1 : 1.1);
  expect(calculateBedrockCost(model, 1000, 500, 200, 100)).toBeCloseTo(expected, 8);
  expect(calculateBedrockInvokeModelCost(model, 1000, 500, 200, 100)).toBeCloseTo(expected, 8);
});

it.each([
  ['anthropic.claude-fable-5-1', 12, 60, 0.3, 15, 24],
  ['anthropic.claude-fable-5-2', 9.6, 48, 0.24, 12, 19.2],
  ['anthropic.claude-mythos-5-2', 9.6, 48, 0.24, 12, 19.2],
] as const)(
  'bills %s at GovCloud rates including both cache write durations',
  (model, input, output, read, write5m, write1h) => {
    const expected = (100 * input + 10 * output + 20 * read + 30 * write5m + 40 * write1h) / 1e6;
    expect(
      calculateBedrockCost(model, 100, 10, 20, 70, 'us-gov-east-1', undefined, 40),
    ).toBeCloseTo(expected, 12);
    expect(
      calculateBedrockInvokeModelCost(model, 100, 10, 20, 70, 'us-gov-west-1', 40),
    ).toBeCloseTo(expected, 12);
  },
);

it('bills one-hour Claude cache writes at 2x the input rate', () => {
  const expectedCost =
    (100 / 1e6) * 2 + (500 / 1e6) * 0.2 + (60 / 1e6) * 2.5 + (40 / 1e6) * 4 + (50 / 1e6) * 10;

  expect(
    calculateBedrockCost(
      'global.anthropic.claude-sonnet-5',
      100,
      50,
      500,
      100,
      'us-east-1',
      undefined,
      40,
    ),
  ).toBeCloseTo(expectedCost, 10);
  expect(
    calculateBedrockInvokeModelCost(
      'global.anthropic.claude-sonnet-5',
      100,
      50,
      500,
      100,
      'us-east-1',
      40,
    ),
  ).toBeCloseTo(expectedCost, 10);
});

it('reports InvokeModel cost for Claude Sonnet 5 (a Claude 5 model) but not legacy Sonnet 4.x', () => {
  // Live QA found the default `bedrock:` (InvokeModel) path reported `cost: 0` for Sonnet 5
  // because the allowlist only covered Fable/Mythos. Sonnet 5 is a Claude 5 model with a
  // verified rate, so it reports cost — the global endpoint at base and regional/geo profiles
  // with the 10% premium. Sonnet 4.6 (legacy Claude 4.x) stays fail-closed.
  const base = (100 / 1e6) * 2 + (200 / 1e6) * 10;
  expect(
    calculateBedrockInvokeModelCost(
      'global.anthropic.claude-sonnet-5',
      100,
      200,
      0,
      0,
      'us-east-2',
    ),
  ).toBeCloseTo(base, 10);
  expect(
    calculateBedrockInvokeModelCost('us.anthropic.claude-sonnet-5', 100, 200, 0, 0, 'us-east-2'),
  ).toBeCloseTo(base * 1.1, 10);
  expect(
    calculateBedrockInvokeModelCost('anthropic.claude-sonnet-4-6', 100, 200, 0, 0, 'us-east-2'),
  ).toBeUndefined();
});

describe('Bedrock Ergo profile pricing', () => {
  const usArn = 'arn:aws:bedrock:us-west-2:123456789012:inference-profile';
  const globalErgo = (300_000 + 5_000 * 3 + 12_000 * 0.03 + 30_000 * 1.25) / 1e6;

  it.each([
    ['global.amazon.ergo-1.0', 'default', 30_000, globalErgo],
    ['global.amazon.ergo-1.0', 'flex', 30_000, globalErgo],
    ['us.amazon.ergo-1.0', 'default', 30_000, globalErgo * 1.1],
    ['us.amazon.ergo-1.0', 'flex', 30_000, globalErgo * 1.1],
    [`${usArn}/us.amazon.ergo-1.0`, 'default', 30_000, globalErgo * 1.1],
    [`${usArn}/us.amazon.ergo-1.0`, 'flex', 30_000, globalErgo * 1.1],
  ] as const)('bills %s cache usage at %s rates', (model, type, writes, expected) => {
    const args = [model, 300_000, 5_000, 12_000, writes, 'us-west-2'] as const;
    expect(calculateBedrockCost(...args, { type })).toBeCloseTo(expected, 12);
    expect(calculateBedrockInvokeModelCost(...args, 0, { type })).toBeCloseTo(expected, 12);
  });

  it.each([
    ['amazon.ergo-1.0', 'default'],
    ['global.amazon.ergo-1.0-custom', 'default'],
    ['global.amazon.ergo-1.0', 'priority'],
  ] as const)('leaves %s unpriced at %s tier', (model, type) => {
    const args = [model, 800, 500, 200, 0, 'us-east-1'] as const;
    expect(calculateBedrockCost(...args, { type })).toBeUndefined();
    expect(calculateBedrockInvokeModelCost(...args, 0, { type })).toBeUndefined();
  });
});

describe('Bedrock Converse Daybreak 5.6 profiles', () => {
  it.each([
    ['global.openai.gpt-5.6-cyber', 'us-east-1', 0.0855625],
    ['global.openai.gpt-5.6-cyber', 'me-south-1', 0.0855625],
    ['global.openai.gpt-daybreak-blue-5.6-sol', 'me-central-1', 0.034225],
    ['us.openai.gpt-daybreak-blue-5.6-sol', 'us-east-1', 0.0376475],
    [
      'arn:aws-us-gov:bedrock:us-gov-east-1:123456789012:inference-profile/us-gov.openai.gpt-5.6-cyber',
      'us-gov-east-1',
      0.115509375,
    ],
  ] as const)(
    'prices uncached input and cache meters separately for %s',
    (model, region, expected) => {
      expect(calculateBedrockCost(model, 700, 1000, 200, 100, region)).toBeCloseTo(expected, 12);
    },
  );

  it.each(['mx-central-1', 'ap-east-1'])(
    'leaves unpublished GPT-5.6 Global routes unpriced in %s',
    (region) => {
      expect(
        calculateBedrockCost('global.openai.gpt-daybreak-blue-5.6-sol', 1000, 10, 0, 0, region),
      ).toBeUndefined();
      expect(
        calculateBedrockCost('global.openai.gpt-5.6-cyber', 1000, 10, 0, 0, region),
      ).toBeUndefined();
    },
  );

  it('uses long-context rates only for Blue and rejects mismatched regions', () => {
    const arn =
      'arn:aws-us-gov:bedrock:us-gov-east-1:123456789012:inference-profile/us-gov.openai.gpt-5.6-cyber';
    expect(calculateBedrockCost(arn, 100, 100, 0, 0, 'us-gov-west-1')).toBeUndefined();
    expect(calculateBedrockCost(arn, 100, 100)).toBeCloseTo(0.0118125, 12);
    const cyber = 'us.openai.gpt-5.6-cyber';
    expect(calculateBedrockCost(cyber, 272_000, 100, 1, 0, 'us-east-1')).toBeUndefined();
    expect(calculateBedrockCost(cyber, 100, 100, 0, 0, 'us-gov-east-1')).toBeUndefined();
    expect(
      calculateBedrockCost(
        'global.openai.gpt-daybreak-blue-5.6-sol',
        272_000,
        100,
        1,
        0,
        'us-east-1',
      ),
    ).toBeCloseTo(2.724501, 12);
  });
});
