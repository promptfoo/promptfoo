import { describe, expect, it } from 'vitest';
import {
  getBedrockModelRouteError,
  getBedrockTextRoute,
} from '../../../src/providers/bedrock/routing';

describe.each(['runtime-chat', 'runtime-responses'] as const)('%s profile validation', (mode) => {
  it.each([
    'zai.glm-5.4',
    'zai.glm-5.3',
    'openai.gpt-5.6-cyber',
    'openai.gpt-daybreak-blue-5.6-sol',
    'moonshotai.kimi-k3',
    'moonshotai.kimi-k3.1',
    'xai.grok-4.6',
    'xai.grok-4.7',
    'openai.gpt-daybreak-blue-6-sol',
    'openai.gpt-daybreak-blue-6-luna',
    'openai.gpt-5.6-sol',
    'openai.gpt-6.2-sol',
    'openai.gpt-6.3-astra',
    'openai.gpt-6-cyber',
    'openai.gpt-6.2-cyber',
  ])('rejects unsupported profiles for the known model %s', (model) => {
    expect(getBedrockModelRouteError(mode, model)).toContain(`us.${model}`);
    for (const prefix of ['eu.', 'fabricated.', 'us.eu.', '']) {
      const id = `${prefix}${model}`;
      for (const selector of [
        id,
        `arn:aws:bedrock:us-east-1:123456789012:inference-profile/${id}`,
      ]) {
        expect(getBedrockModelRouteError(mode, selector)).toContain('a system inference profile');
      }
    }
    for (const id of [model, `us.${model}`]) {
      expect(
        getBedrockModelRouteError(mode, `arn:aws:bedrock:us-east-1::foundation-model/${id}`),
      ).toContain('a system inference profile');
    }
  });

  it.each([
    'us-gov.openai.gpt-daybreak-blue-5.6-sol',
    'in.openai.gpt-5.6-cyber',
    'in.openai.gpt-5.4',
  ])('rejects unpublished profile %s', (model) => {
    expect(getBedrockModelRouteError(mode, model)).toContain('a system inference profile');
  });

  it.each(['us-gov', 'in'])('rejects the %s profile for a model without one', (prefix) => {
    expect(getBedrockModelRouteError(mode, prefix + '.openai.gpt-5.6-sol')).toContain(
      'a system inference profile',
    );
  });

  it.each([
    'us.openai.gpt-5.4',
    'global.openai.gpt-5.5',
    'global.openai.gpt-6.3-astra',
    'us.openai.gpt-6.2-astra',
    'us.openai.gpt-6-cyber',
    'global.openai.gpt-6-cyber',
    'us.openai.gpt-6.2-cyber',
    'global.openai.gpt-6.2-cyber',
    'in.openai.gpt-5.6-luna',
    'in.openai.gpt-5.6-terra',
    'us.openai.gpt-5.6-cyber',
    'global.openai.gpt-5.6-cyber',
    'us.openai.gpt-daybreak-blue-5.6-sol',
    'global.openai.gpt-daybreak-blue-5.6-sol',
    'us-gov.openai.gpt-5.6-cyber',
    'us-gov.openai.gpt-5.4',
    'us-gov.openai.gpt-5.6-terra',
    'us-gov.openai.gpt-5.6-luna',
    'us.zai.glm-5.3',
    'global.zai.glm-5.3',
    'us.moonshotai.kimi-k3',
    'in.moonshotai.kimi-k3',
    'global.moonshotai.kimi-k3',
    'us.moonshotai.kimi-k3.1',
    'in.moonshotai.kimi-k3.1',
    'global.moonshotai.kimi-k3.1',
    'us.xai.grok-4.6',
    'global.xai.grok-4.6',
    'us.xai.grok-4.7',
    'global.xai.grok-4.7',
  ])('accepts supported profile %s and its system ARN', (model) => {
    const region = model.startsWith('in.') ? 'ap-south-1' : 'us-east-1';
    expect(getBedrockModelRouteError(mode, model)).toBeUndefined();
    expect(
      getBedrockModelRouteError(
        mode,
        `arn:aws:bedrock:${region}:123456789012:inference-profile/${model}`,
      ),
    ).toBeUndefined();
  });

  it('leaves opaque selectors with repeated GPT prefixes to the service', () => {
    const selector = `vendor${'.gpt-'.repeat(10_000)}/eu.openai.gpt-6.3-astra`;
    expect(getBedrockModelRouteError(mode, selector)).toBeUndefined();
  });

  it.each([
    'eu.openai.gpt-7-future',
    'eu.openai.gpt-6.2-cyber-future',
    'arn:aws:bedrock:us-east-1:123456789012:custom-model/my.eu.openai.gpt-5.6-sol',
    'arn:aws:bedrock:us-east-1:123456789012:custom-model/my.eu.openai.gpt-daybreak-blue-6-sol',
    'eu.zai.glm-future',
    'eu.moonshotai.kimi-k4',
    'eu.xai.grok-4.8',
    'vendor.future-model',
    'moonshotai.kimi-k3-custom',
    'moonshotai.kimi-k3.1-custom',
    'arn:aws:bedrock:us-east-1:123456789012:inference-profile/eu.vendor.future-model',
    'arn:aws:bedrock:us-east-1:123456789012:custom-model/my.eu.zai.glm-5.3',
    'arn:aws:bedrock:us-east-1:123456789012:custom-model/my.eu.moonshotai.kimi-k3',
    'arn:aws:bedrock:us-east-1:123456789012:custom-model/my.eu.xai.grok-4.7',
  ])('leaves unknown or opaque model %s to the service', (model) => {
    expect(getBedrockModelRouteError(mode, model)).toBeUndefined();
  });
});

const datedHaiku = 'anthropic.claude-haiku-4-5-20251001-v1:0';
it.each([
  ['bedrock:anthropic.claude-haiku-4-5', 'messages', 'anthropic.claude-haiku-4-5'],
  ['bedrock:converse:anthropic.claude-haiku-4-5', 'converse', 'anthropic.claude-haiku-4-5'],
  [`bedrock:${datedHaiku}`, 'invoke', datedHaiku],
  [`bedrock:global.${datedHaiku}`, 'invoke', `global.${datedHaiku}`],
])('routes the Haiku selector %s to %s', (id, apiMode, modelId) => {
  expect(getBedrockTextRoute(id)).toEqual({ apiMode, modelId });
});
