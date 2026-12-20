// AWS lists in-region Responses and Chat Completions on Mantle for these frontier models.
// Use these regions for defaults and diagnostics. An explicitly configured region wins.
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-cards-openai.html
export const BEDROCK_OPENAI_MANTLE_REGIONS = new Map<string, readonly string[]>([
  ['openai.gpt-6.3-astra', ['us-east-1']],
  ['openai.gpt-6.2-astra', ['us-east-1']],
  ['openai.gpt-6.2-sol', ['us-east-1']],
  ['openai.gpt-6.1-sol', ['us-east-1']],
  ['openai.gpt-6.1-terra', ['us-east-1']],
  ['openai.gpt-6-astra', ['us-west-2', 'us-east-1']],
  ['openai.gpt-6-sol', ['us-east-1']],
  ['openai.gpt-6-luna', ['us-east-1']],
  ['openai.gpt-5.6-sol', ['us-east-1', 'us-east-2']],
  ['openai.gpt-daybreak-blue-5.6-sol', ['us-east-2']],
  ['openai.gpt-5.6-cyber', ['us-east-2', 'us-gov-east-1']],
  [
    'openai.gpt-5.6-terra',
    ['us-east-1', 'us-east-2', 'us-west-2', 'us-gov-west-1', 'us-gov-east-1'],
  ],
  [
    'openai.gpt-5.6-luna',
    ['us-east-1', 'us-east-2', 'us-west-2', 'us-gov-west-1', 'us-gov-east-1'],
  ],
  ['openai.gpt-5.5', ['us-east-1', 'us-east-2']],
  ['openai.gpt-5.4', ['us-east-1', 'us-east-2', 'us-west-2', 'us-gov-west-1']],
]);

export function getBedrockCapabilityModelName(model: string): string {
  return model === 'openai.gpt-daybreak-blue-5.6-sol'
    ? 'gpt-5.6-sol'
    : model.replace(/^(openai|xai)\./, '');
}

export function getBedrockMantleBillingModelName(model: string): string {
  const name = model.replace(/^(openai|xai)\./, '');
  return /^gpt-5\.6(?:-|$)/.test(name) ||
    name === 'gpt-daybreak-blue-5.6-sol' ||
    name === 'grok-4.3'
    ? `bedrock:${name}`
    : name;
}

// Runtime profiles with a Chat Completions InvokeModel body. Rates are Global Standard
// USD per million tokens. Geographic profiles add the Bedrock regional premium.
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-zai-glm-5-4.html
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-moonshot-ai-kimi-k3-1-highspeed.html
const glmProfiles = ['us', 'global'];
const kimiProfiles = ['us', 'in', 'global'];
export const GLM_AND_KIMI_MODELS = new Map([
  [
    'zai.glm-5.3',
    {
      name: 'GLM 5.3',
      profiles: glmProfiles,
      rates: { input: 1.68, output: 5.28, read: 0.312, write: 2.1 },
    },
  ],
  [
    'zai.glm-5.4',
    {
      name: 'GLM 5.4',
      profiles: glmProfiles,
      rates: { input: 1.4, output: 4.4, read: 0.26, write: 1.75 },
    },
  ],
  [
    'moonshotai.kimi-k3',
    {
      name: 'Kimi K3',
      profiles: kimiProfiles,
      rates: { input: 3, output: 15, read: 0.3, write: 3.75 },
    },
  ],
  [
    'moonshotai.kimi-k3.1',
    {
      name: 'Kimi K3.1 Pro',
      profiles: kimiProfiles,
      rates: { input: 4, output: 20, read: 0.2, write: 5 },
    },
  ],
]);

export function getGlmOrKimiProfile(id: string) {
  const match = /(?:^|:inference-profile\/)([^.:/]+)\.((?:zai|moonshotai)\.[^/]+)$/.exec(id);
  if (!match) {
    return undefined;
  }
  const [, scope, modelId] = match;
  const model = GLM_AND_KIMI_MODELS.get(modelId);
  return model?.profiles.includes(scope) ? { scope, modelId, model } : undefined;
}
