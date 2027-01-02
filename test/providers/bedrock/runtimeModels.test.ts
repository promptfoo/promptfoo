import { describe, expect, it } from 'vitest';
import { AwsBedrockConverseProvider } from '../../../src/providers/bedrock/converse';
import {
  AwsBedrockCompletionProvider,
  assertBedrockModelIsAvailable,
  BEDROCK_MODEL,
  getHandlerForModel,
} from '../../../src/providers/bedrock/index';
import {
  calculateBedrockCost,
  calculateBedrockInvokeModelCost,
  getBedrockPricing,
} from '../../../src/providers/bedrock/pricing';
import { isRejectedPrefixedGrokId } from '../../../src/providers/bedrock/routing';
import { awsProviderFactories } from '../../../src/providers/families/aws';

const factory = awsProviderFactories.find((candidate) => candidate.test('bedrock:'))!;

describe('Bedrock Runtime model compatibility', () => {
  it.each(['zai.glm-5.3', 'moonshotai.kimi-k3', 'moonshotai.kimi-k3.1'])(
    'rejects the bare %s ID before constructing a Converse provider',
    async (model) => {
      await expect(factory.create(`bedrock:converse:${model}`, {}, {} as never)).rejects.toThrow(
        `bedrock:us.${model}`,
      );
    },
  );

  it.each(['mantle', 'responses', 'messages', 'converse'])(
    'rejects the bare GLM 5.4 ID on %s',
    async (api) => {
      await expect(factory.create(`bedrock:${api}:zai.glm-5.4`, {}, {} as never)).rejects.toThrow(
        'us.zai.glm-5.4',
      );
    },
  );

  it.each([
    'anthropic.claude-fable-5-1',
    'anthropic.claude-mythos-5-1',
    'anthropic.claude-fable-5-2',
    'anthropic.claude-mythos-5-2',
    'anthropic.claude-opus-5-6',
    'anthropic.claude-sonnet-5-6',
  ])('rejects the bare %s ID on Converse and InvokeModel', async (model) => {
    await expect(factory.create(`bedrock:converse:${model}`, {}, {} as never)).rejects.toThrow(
      `bedrock:global.${model}`,
    );
    expect(() => getHandlerForModel(model)).toThrow(`bedrock:us.${model}`);
    expect(getHandlerForModel(`global.${model}`)).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
    expect(getHandlerForModel(`us.${model}`)).toBe(BEDROCK_MODEL.CLAUDE_MESSAGES);
  });

  it.each(['xai.grok-4.7', 'zai.glm-5.3', 'moonshotai.kimi-k3', 'moonshotai.kimi-k3.1'])(
    'keeps application profile resources opaque for %s',
    (model) => {
      const prefix = 'arn:aws:bedrock:us-east-1:123456789012:';
      expect(() =>
        assertBedrockModelIsAvailable(`${prefix}application-inference-profile/${model}`),
      ).not.toThrow();
      expect(() => assertBedrockModelIsAvailable(`${prefix}inference-profile/${model}`)).toThrow(
        'requires a cross-region inference profile',
      );
    },
  );

  it.each(['xai.grok-4.7', 'zai.glm-5.3', 'moonshotai.kimi-k3', 'moonshotai.kimi-k3.1'])(
    'rejects the foundation-model ARN for %s before constructing a Converse provider',
    async (model) => {
      const arn = `arn:aws:bedrock:us-east-1::foundation-model/${model}`;
      await expect(factory.create(`bedrock:converse:${arn}`, {}, {} as never)).rejects.toThrow(
        `bedrock:us.${model}`,
      );
    },
  );

  it.each(['', 'completion:', 'converse:'])(
    'offers a Grok 4.7 profile for the unsupported %s prefixed selector',
    async (selector) => {
      await expect(
        factory.create(`bedrock:${selector}eu.xai.grok-4.7`, {}, {} as never),
      ).rejects.toThrow('bedrock:converse:us.xai.grok-4.7');
    },
  );

  it('offers a Grok 4.7 profile when the native handler rejects an unsupported prefix', () => {
    expect(() => getHandlerForModel('eu.xai.grok-4.7')).toThrow('bedrock:converse:us.xai.grok-4.7');
  });

  it.each([
    'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/grok-eval',
    'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.xai.grok-4.7',
  ])('uses the xAI request contract for %s', async (arn) => {
    const config = { inferenceModelType: 'xai' as const, max_tokens: 128, region: 'us-east-1' };
    const handler = getHandlerForModel(arn, config);
    expect(handler).toBe(BEDROCK_MODEL.OPENAI_COMPAT);
    expect(await handler.params(config, 'Hello', [], arn)).toMatchObject({
      messages: [{ role: 'user', content: 'Hello' }],
      max_tokens: 128,
    });
  });

  it.each(['', 'completion:', 'converse:'])(
    'preserves Grok profile ARNs through the %s native selector',
    async (selector) => {
      for (const arn of [
        'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.xai.grok-4.7',
        'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/team.xai.eval',
      ]) {
        const provider = await factory.create(
          `bedrock:${selector}${arn}`,
          { config: { inferenceModelType: 'xai', region: 'us-east-1' } },
          {} as never,
        );
        expect(provider).toBeInstanceOf(
          selector === 'converse:' ? AwsBedrockConverseProvider : AwsBedrockCompletionProvider,
        );
        expect(isRejectedPrefixedGrokId(arn, true)).toBe(true);
      }
    },
  );

  it.each(['flex', 'priority', 'reserved'])(
    'rejects the %s tier for Grok 4.7 Converse',
    async (type) => {
      const provider = await factory.create(
        'bedrock:converse:us.xai.grok-4.7',
        { config: { serviceTier: { type } } },
        {} as never,
      );
      await expect(provider.callApi('Hello')).rejects.toThrow(
        'Grok 4.7 Converse supports the default service tier only',
      );
    },
  );

  it.each(['us.xai.grok-4.7', 'global.xai.grok-4.7'])(
    'loads %s through Converse without selecting Mantle',
    async (model) => {
      expect(isRejectedPrefixedGrokId(model, false)).toBe(false);
      expect(isRejectedPrefixedGrokId(model, true)).toBe(true);
      const provider = await factory.create(
        `bedrock:converse:${model}`,
        { config: { region: 'us-east-1' } },
        {} as never,
      );
      expect(provider).toBeInstanceOf(AwsBedrockConverseProvider);
      expect(provider.id()).toBe(`bedrock:converse:${model}`);
    },
  );

  it.each(['us', 'global'])(
    'loads bare and explicit completion Grok 4.7 profiles for %s',
    async (geo) => {
      for (const prefix of ['', 'completion:']) {
        const provider = await factory.create(
          `bedrock:${prefix}${geo}.xai.grok-4.7`,
          {},
          {} as never,
        );
        expect(provider).toBeInstanceOf(AwsBedrockCompletionProvider);
      }
    },
  );

  it.each(['', 'completion:', 'converse:', 'responses:', 'mantle:'])(
    'explains the required Grok 4.7 profile for the %s bare selector',
    async (selector) => {
      await expect(
        factory.create(`bedrock:${selector}xai.grok-4.7`, {}, {} as never),
      ).rejects.toThrow('bedrock:converse:us.xai.grok-4.7');
    },
  );

  it.each([
    'us.amazon.ergo-1.0',
    'global.amazon.ergo-1.0',
    'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.amazon.ergo-1.0',
    'us.xai.grok-4.7',
    'global.xai.grok-4.7',
    'us.zai.glm-5.3',
    'us.zai.glm-5.4',
    'global.zai.glm-5.4',
    'arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.zai.glm-5.4',
    'global.zai.glm-5.3',
    'us.moonshotai.kimi-k3',
    'global.moonshotai.kimi-k3',
    'in.moonshotai.kimi-k3',
    'us.moonshotai.kimi-k3.1',
    'global.moonshotai.kimi-k3.1',
    'in.moonshotai.kimi-k3.1',
  ])('uses the OpenAI request and response contract for %s', async (model) => {
    const handler = getHandlerForModel(model);
    expect(handler).toBe(BEDROCK_MODEL.OPENAI_COMPAT);
    const config = { region: 'us-east-1', max_tokens: 256 };
    const params = await handler.params(config, 'Hello', [], model);
    expect(params).toMatchObject({
      messages: [{ role: 'user', content: 'Hello' }],
      max_tokens: 256,
    });
    expect(handler.output({}, { choices: [{ message: { content: 'READY' } }] })).toBe('READY');
  });

  it.each([
    ['us.xai.grok-4.7', 'xhigh'],
    ['global.zai.glm-5.3', 'max'],
  ] as const)('forwards the highest reasoning effort for %s', async (model, reasoning_effort) => {
    const config = { region: 'us-east-1', reasoning_effort };
    expect(await getHandlerForModel(model).params(config, 'Hello', [], model)).toMatchObject({
      reasoning_effort,
    });
  });

  it.each(['zai.glm-5.3', 'moonshotai.kimi-k3', 'moonshotai.kimi-k3.1'])(
    'explains why the bare %s model cannot use on-demand InvokeModel',
    (model) => {
      expect(() => getHandlerForModel(model)).toThrow(`bedrock:us.${model}`);
    },
  );

  it.each([
    'amazon.ergo-1.0',
    'eu.amazon.ergo-1.0',
    'arn:aws:bedrock:us-east-1::foundation-model/amazon.ergo-1.0',
  ])('requires a published Ergo inference profile for %s', (model) => {
    expect(() => getHandlerForModel(model)).toThrow('global.amazon.ergo-1.0');
  });
});

it.each(['moonshotai.kimi-k3', 'moonshotai.kimi-k3.1'])(
  'includes the India Kimi profile in the bare-ID correction for %s',
  (model) => {
    expect(() => getHandlerForModel(model)).toThrow(`bedrock:in.${model}"`);
  },
);

describe('Bedrock Runtime pricing', () => {
  it.each([
    ['us.xai.grok-4.7', 2.2, 6.6, 0.55, 0],
    ['us.zai.glm-5.3', 1.848, 5.808, 0.3432, 2.31],
    ['us.zai.glm-5.4', 1.54, 4.84, 0.286, 1.925],
    ['global.zai.glm-5.4', 1.4, 4.4, 0.26, 1.75],
    ['global.zai.glm-5.3', 1.68, 5.28, 0.312, 2.1],
    ['global.xai.grok-4.7', 2, 6, 0.5, 0],
    ['us.moonshotai.kimi-k3', 3.3, 16.5, 0.33, 4.125],
    ['global.moonshotai.kimi-k3', 3, 15, 0.3, 3.75],
    ['us.moonshotai.kimi-k3.1', 4.4, 22, 0.22, 5.5],
    ['global.moonshotai.kimi-k3.1', 4, 20, 0.2, 5],
  ] as const)('prices %s cache usage and service tiers', (model, input, output, read, write) => {
    for (const [type, multiplier] of [
      ['default', 1],
      ['priority', 1.75],
      ['flex', 0.5],
    ] as const) {
      const writes = write > 0 ? 100 : 0;
      const expected =
        ((800 * input + 500 * output + 200 * read + writes * write) / 1e6) * multiplier;
      expect(calculateBedrockCost(model, 800, 500, 200, writes, 'us-east-1', { type })).toBeCloseTo(
        expected,
        12,
      );
      expect(
        calculateBedrockCost(
          `arn:aws:bedrock:us-east-1:123456789012:inference-profile/${model}`,
          800,
          500,
          200,
          writes,
          'us-east-1',
          { type },
        ),
      ).toBeCloseTo(expected, 12);
    }
    expect(
      calculateBedrockCost(model, 800, 500, 200, 0, 'us-east-1', { type: 'reserved' }),
    ).toBeUndefined();
  });

  it.each(['us.zai.glm-5.4', 'global.xai.grok-4.6'])('rejects negative usage for %s', (model) => {
    expect(calculateBedrockCost(model, -1, 2, 10, 0, 'us-east-1')).toBeUndefined();
  });

  it.each([
    'us.xai.grok-4.6',
    'global.xai.grok-4.6',
    'us.xai.grok-4.7',
    'global.xai.grok-4.7',
    'us.zai.glm-5.3',
    'global.zai.glm-5.3',
    'us.zai.glm-5.4',
    'us.moonshotai.kimi-k3',
    'global.moonshotai.kimi-k3',
    'in.moonshotai.kimi-k3',
    'us.moonshotai.kimi-k3.1',
    'global.moonshotai.kimi-k3.1',
    'in.moonshotai.kimi-k3.1',
    'a1b2c3d4e5',
  ])('does not infer catalog pricing from application profile resource %s', async (resource) => {
    const arn = `arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/${resource}`;
    expect(calculateBedrockCost(arn, 800, 500, 200, 0, 'us-east-1')).toBeUndefined();
    expect(calculateBedrockInvokeModelCost(arn, 800, 500, 200)).toBeUndefined();
    const config = { inferenceModelType: 'xai' as const, region: 'us-east-1' };
    expect(getHandlerForModel(arn, config)).toBe(BEDROCK_MODEL.OPENAI_COMPAT);
    const provider = await factory.create(`bedrock:converse:${arn}`, { config }, {} as never);
    expect(provider).toBeInstanceOf(AwsBedrockConverseProvider);
    expect(provider.id()).toBe(`bedrock:converse:${arn}`);
  });

  it('limits GLM 5.4 costs to the source regions for each profile', () => {
    const us = 'us.zai.glm-5.4';
    const global = 'global.zai.glm-5.4';
    const arn = 'arn:aws:bedrock:us-east-2:123456789012:inference-profile/' + us;
    expect(calculateBedrockCost(arn, 1000, 1000)).toBeCloseTo(0.00638, 12);
    expect(calculateBedrockCost(arn, 1000, 1000, 0, 0, 'us-east-1')).toBeUndefined();
    expect(calculateBedrockCost(us, 1000, 1000, 0, 0, 'ca-west-1')).toBeUndefined();
    expect(calculateBedrockCost(global, 1000, 1000, 0, 0, 'ca-west-1')).toBeCloseTo(0.0058, 12);
    expect(calculateBedrockCost(global, 1000, 1000, 0, 0, 'us-gov-east-1')).toBeUndefined();
    expect(calculateBedrockCost(global, 1000, 1000, 0, 0, 'me-central-1')).toBeUndefined();
  });

  it('does not price unlisted GLM cache durations or invalid meters', () => {
    const id = 'global.zai.glm-5.4';
    expect(calculateBedrockCost(id, 100, 100, 0, 10, undefined, undefined, 10)).toBeUndefined();
    expect(calculateBedrockCost(id, 100, -1)).toBeUndefined();
    expect(calculateBedrockCost(id, 100, 100, 0.5)).toBeUndefined();
    expect(calculateBedrockCost(id, Number.MAX_SAFE_INTEGER, 100, 1)).toBeUndefined();
    expect(calculateBedrockCost(id, Number.MAX_SAFE_INTEGER, 1)).toBeUndefined();
  });

  it.each(['zai.glm-5.3', 'zai.glm-5.4', 'zai.glm-5.future'])(
    'does not reuse GLM 5 pricing for %s',
    (id) => {
      expect(getBedrockPricing(`us.${id}`, 'us-east-1')).toBeUndefined();
      expect(calculateBedrockCost(id, 800, 500)).toBeUndefined();
      expect(calculateBedrockCost(`eu.${id}`, 800, 500)).toBeUndefined();
      expect(
        calculateBedrockCost(`arn:aws:bedrock:us-east-1::foundation-model/us.${id}`, 800, 500),
      ).toBeUndefined();
    },
  );

  it.each([
    ['in.moonshotai.kimi-k3', (800 * 3.3 + 500 * 16.5 + 200 * 0.33 + 100 * 4.125) / 1e6],
    [
      'arn:aws:bedrock:ap-south-1:123456789012:inference-profile/in.moonshotai.kimi-k3',
      (800 * 3.3 + 500 * 16.5 + 200 * 0.33 + 100 * 4.125) / 1e6,
    ],
    ['in.moonshotai.kimi-k3.1', (800 * 4.4 + 500 * 22 + 200 * 0.22 + 100 * 5.5) / 1e6],
    [
      'arn:aws:bedrock:ap-south-1:123456789012:inference-profile/in.moonshotai.kimi-k3.1',
      (800 * 4.4 + 500 * 22 + 200 * 0.22 + 100 * 5.5) / 1e6,
    ],
  ])('prices published India Kimi usage for %s', (model, expected) => {
    for (const region of ['ap-south-1', 'ap-south-2']) {
      expect(calculateBedrockCost(model, 800, 500, 200, 100, region)).toBeCloseTo(expected, 12);
      expect(
        calculateBedrockCost(model, 800, 500, 200, 100, region, { type: 'default' }),
      ).toBeCloseTo(expected, 12);
      for (const type of ['priority', 'flex', 'reserved'] as const) {
        expect(calculateBedrockCost(model, 800, 500, 200, 100, region, { type })).toBeUndefined();
      }
    }
    expect(
      calculateBedrockInvokeModelCost(model, 800, 500, 200, 100, 'ap-south-1'),
    ).toBeUndefined();
  });

  it.each(['us', 'in', 'global'].flatMap((geo) => [`${geo}.kimi-k3`, `${geo}.kimi-k3.1`]))(
    'sends a configured Kimi InvokeModel tier on the %s profile',
    async (profile) => {
      const id = profile.replace('.', '.moonshotai.');
      const handler = getHandlerForModel(id);
      const config = { service_tier: 'flex' as const, region: 'us-east-1' };
      expect(await handler.params(config, 'Hello', [], id)).toMatchObject({ service_tier: 'flex' });
      expect(await handler.params({}, 'Hello', [], id)).not.toHaveProperty('service_tier');
    },
  );

  it('does not invent cache-write pricing for Grok 4.7', () => {
    expect(calculateBedrockCost('global.xai.grok-4.7', 800, 500, 200, 100)).toBeUndefined();
  });

  it('requires a known partition for Grok 4.7 geographic pricing', () => {
    expect(calculateBedrockCost('us.xai.grok-4.7', 1, 0)).toBeUndefined();
    expect(
      calculateBedrockCost(
        'arn:aws-us-gov:bedrock:us-gov-west-1:123456789012:inference-profile/us.xai.grok-4.7',
        1,
        0,
      ),
    ).toBeCloseTo(2.64 / 1e6, 12);
  });

  it.each(['us-gov-east-1', 'us-gov-west-1'])(
    'prices only the supported Grok 4.7 profile in %s',
    (region) => {
      const cost = (800 * 2.64 + 500 * 7.92 + 200 * 0.66) / 1e6;
      expect(calculateBedrockCost('us.xai.grok-4.7', 800, 500, 200, 0, region)).toBeCloseTo(
        cost,
        12,
      );
      expect(
        calculateBedrockInvokeModelCost('us.xai.grok-4.7', 800, 500, 200, 0, region, 0, {
          type: 'flex',
        }),
      ).toBeCloseTo(cost * 0.5, 12);
      expect(calculateBedrockCost('global.xai.grok-4.7', 800, 500, 200, 0, region)).toBeUndefined();
    },
  );
});
