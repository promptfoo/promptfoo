import { isBedrockGemma4Model } from './gemma';
import { BEDROCK_OPENAI_MANTLE_REGIONS } from './openaiModels';

// Pure routing helpers shared by the provider factory and browser configuration UI.
// Keep this module free of SDK, environment, and other server-only imports.
export type BedrockApiMode =
  'invoke' | 'converse' | 'responses' | 'chat' | 'messages' | 'runtime-chat' | 'runtime-responses';

const SYSTEM_PROFILE_ARN_PREFIX = /^arn:[^:]+:bedrock:[^:]+:[^:]*:inference-profile\//;
const FOUNDATION_MODEL_ARN_PREFIX = /^arn:[^:]+:bedrock:[^:]*:[^:]*:foundation-model\//;

export function isBedrockErgoProfile(modelName: string): boolean {
  const id = modelName.replace(SYSTEM_PROFILE_ARN_PREFIX, '');
  return id === 'us.amazon.ergo-1.0' || id === 'global.amazon.ergo-1.0';
}

export function getBedrockGlmProfile(modelName: string) {
  const match =
    /^(?:arn:aws:bedrock:([a-z0-9-]+):\d{12}:inference-profile\/)?(us|global)\.zai\.glm-(5\.[34])$/.exec(
      modelName,
    );
  return match && { region: match[1], scope: match[2], version: match[3] };
}

export function isBedrockErgoModel(modelName: string, inferenceModelType?: string): boolean {
  return (
    isBedrockErgoProfile(modelName) ||
    (inferenceModelType === 'ergo' && modelName.includes(':application-inference-profile/'))
  );
}

export function assertBedrockModelRoute(mode: BedrockApiMode, modelName: string): void {
  const error = getBedrockModelRouteError(mode, modelName);
  if (error) {
    throw new Error(error);
  }
}

export function getBedrockModelRouteError(
  mode: BedrockApiMode,
  modelName: string,
): string | undefined {
  const foundationModel = modelName.replace(FOUNDATION_MODEL_ARN_PREFIX, '');
  const profileModel = foundationModel.replace(SYSTEM_PROFILE_ARN_PREFIX, '');
  const isFoundationModelArn = foundationModel !== modelName;
  if (mode !== 'invoke' && /^(?:us|global)\.twelvelabs\.pegasus-1-5-v1:0$/.test(profileModel)) {
    return 'TwelveLabs Pegasus 1.5 requires InvokeModel. Use bedrock:' + profileModel + '.';
  }
  if (
    mode !== 'invoke' &&
    /^(?:(?:us|eu|apac|global)\.)?twelvelabs\.pegasus-1-2-v1:0$/.test(profileModel)
  ) {
    return 'TwelveLabs Pegasus 1.2 requires InvokeModel. Use bedrock:' + profileModel + '.';
  }
  const runtimeOnly = /^(?:[^:/]+\.)?(amazon\.ergo-1\.0|zai\.glm-5\.4)$/.exec(profileModel)?.[1];
  if (runtimeOnly) {
    const ergo = runtimeOnly === 'amazon.ergo-1.0';
    const name = ergo ? 'Ergo 1.0' : 'GLM 5.4';
    if (mode === 'chat' || mode === 'responses' || mode === 'messages') {
      const api = mode === 'chat' ? 'chat' : 'responses';
      return `${name} requires Bedrock Runtime. Use bedrock:runtime:${api}:us.${runtimeOnly} or bedrock:runtime:${api}:global.${runtimeOnly}.`;
    }
    if (!isBedrockErgoProfile(modelName) && !getBedrockGlmProfile(modelName)) {
      return `${name} requires a ${ergo ? 'cross-region' : 'system'} inference profile. Use us.${runtimeOnly} or global.${runtimeOnly}.`;
    }
  }
  const bareGemma = profileModel.replace(/^[^.]+\.(?=google\.)/, '');
  if (
    isBedrockGemma4Model(bareGemma) &&
    (modelName !== bareGemma || (mode !== 'chat' && mode !== 'responses'))
  ) {
    return `Gemma 4 requires Bedrock Mantle. Use bedrock:responses:${bareGemma} or bedrock:mantle:${bareGemma}.`;
  }
  if (mode !== 'runtime-chat' && mode !== 'runtime-responses') {
    return undefined;
  }
  if (modelName.includes(':application-inference-profile/')) {
    return 'Bedrock Runtime Chat and Responses do not support application inference profiles. Use a foundation model or system inference profile.';
  }
  if (
    mode === 'runtime-responses' &&
    /(?:^|[/.])openai\.gpt-oss-(?:safeguard-)?(?:20b|120b)(?:-1:0)?$/.test(modelName)
  ) {
    return 'GPT OSS does not support Bedrock Runtime Responses. Use Runtime Chat or Mantle Responses.';
  }
  if (/^(?:[^:/]+\.)?zai\.glm-5\.3$/.test(profileModel) && !getBedrockGlmProfile(modelName)) {
    return 'GLM 5.3 on Bedrock Runtime requires a system inference profile, such as us.zai.glm-5.3 or global.zai.glm-5.3.';
  }
  const kimiVersion = /^(?:[^:/]+\.)?moonshotai\.kimi-k3(\.1)?$/.exec(profileModel);
  if (
    kimiVersion &&
    (isFoundationModelArn || !/^(?:us|in|global)\.moonshotai\.kimi-k3(?:\.1)?$/.test(profileModel))
  ) {
    const model = `moonshotai.kimi-k3${kimiVersion[1] ?? ''}`;
    return `Kimi K3${kimiVersion[1] ?? ''} on Bedrock Runtime requires a system inference profile, such as us.${model}, in.${model}, or global.${model}.`;
  }
  if (
    /^(?:[^:/]+\.)?xai\.grok-4\.[67]$/.test(profileModel) &&
    (isFoundationModelArn || !NATIVE_GROK_PROFILE_MODELS.has(profileModel))
  ) {
    const grok = profileModel.slice(profileModel.lastIndexOf('xai.'));
    return `Grok 4.6 and 4.7 on Bedrock Runtime require a system inference profile, such as us.${grok} or global.${grok}.`;
  }
  // Leave opaque ARNs alone. Without a prefix, slice(0) keeps the bare ID.
  const gpt = /[:/]/.test(profileModel)
    ? undefined
    : profileModel.slice(profileModel.lastIndexOf('.gpt-') + 1);
  // Validate published GPT profiles while allowing future profile IDs to reach Bedrock.
  const knownGpt = gpt && BEDROCK_OPENAI_MANTLE_REGIONS.has(`openai.${gpt}`);
  const supportedGptProfile =
    profileModel === `us.openai.${gpt}` ||
    profileModel === `global.openai.${gpt}` ||
    /^us-gov\.openai\.gpt-(?:5\.4|5\.6-cyber)$/.test(profileModel) ||
    /^(?:in|us-gov)\.openai\.gpt-5\.6-(?:luna|terra)$/.test(profileModel);
  if (
    /^(?:openai\.)?gpt-\d/.test(profileModel) ||
    (knownGpt && (isFoundationModelArn || !supportedGptProfile))
  ) {
    const example = knownGpt ? gpt : 'gpt-5.6-sol';
    return `Closed OpenAI GPT models on Bedrock Runtime require a system inference profile, such as us.openai.${example} or global.openai.${example}.`;
  }
  return undefined;
}

export function isRejectedPrefixedMythosId(modelName: string): boolean {
  return /^[^.]+\.(anthropic\.claude-mythos-(?:5|preview))$/.test(modelName);
}

// Grok Runtime profiles are served natively; inference profiles are invalid Mantle IDs.
// These are the backend's existing compatibility rules, not an exhaustive model catalog.
const NATIVE_GROK_PROFILE_MODELS = new Set([
  'us.xai.grok-4.6',
  'global.xai.grok-4.6',
  'us.xai.grok-4.7',
  'global.xai.grok-4.7',
]);

export function isRejectedPrefixedGrokId(
  modelName: string,
  explicitMantleRequest: boolean,
): boolean {
  return (
    modelName.includes('.xai.') &&
    // Native profile ARNs are not model IDs in Mantle's namespace. They may contain
    // the model ID or a user-chosen name; let the native provider handle them.
    (explicitMantleRequest ||
      (!modelName.startsWith('arn:') && !NATIVE_GROK_PROFILE_MODELS.has(modelName)))
  );
}

// Runtime Messages uses the inference profile IDs in each AWS model card. Mantle
// takes a bare model ID, which can differ from the Runtime ID (for example Haiku 4.5).
const RUNTIME_MESSAGES_PROFILES = new Map<string, readonly string[]>([
  ['anthropic.claude-opus-5-6', ['us', 'us-gov', 'global']],
  ['anthropic.claude-sonnet-5-6', ['us', 'in', 'us-gov', 'global']],
  ['anthropic.claude-fable-5', ['us', 'global']],
  ['anthropic.claude-fable-5-1', ['us', 'global']],
  ['anthropic.claude-mythos-5-1', ['us', 'global']],
  ['anthropic.claude-fable-5-2', ['us', 'eu', 'global']],
  ['anthropic.claude-mythos-5-2', ['us', 'eu', 'global']],
  ['anthropic.claude-haiku-4-5-20251001-v1:0', ['us', 'eu', 'au', 'jp', 'in', 'global']],
  ['anthropic.claude-haiku-5-5', ['us', 'ca', 'eu', 'au', 'jp', 'in', 'us-gov', 'global']],
  ['anthropic.claude-opus-4-7', ['us', 'eu', 'jp', 'au', 'global']],
  ['anthropic.claude-opus-4-8', ['us', 'eu', 'jp', 'au', 'us-gov', 'global']],
  ['anthropic.claude-opus-5', ['us', 'eu', 'au', 'in', 'global']],
  ['anthropic.claude-opus-5-5', ['us', 'eu', 'au', 'jp', 'us-gov', 'global']],
  ['anthropic.claude-sonnet-5', ['us', 'eu', 'au', 'in', 'global']],
  ['anthropic.claude-sonnet-5-5', ['us', 'ca', 'eu', 'au', 'jp', 'us-gov', 'global']],
]);

const IN_REGION_RUNTIME_MESSAGES_MODELS = new Map<string, readonly string[]>([
  ['anthropic.claude-haiku-5-5', ['eu-west-2']],
  ['anthropic.claude-opus-5', ['ap-northeast-2']],
  ['anthropic.claude-opus-5-5', ['eu-west-2', 'ap-northeast-2']],
  ['anthropic.claude-sonnet-5', ['eu-west-2', 'ap-northeast-2', 'ap-southeast-1']],
  ['anthropic.claude-sonnet-5-5', ['eu-west-2']],
]);

export function isBedrockRuntimeMessagesModel(modelName: string, region?: string): boolean {
  if (region && IN_REGION_RUNTIME_MESSAGES_MODELS.get(modelName)?.includes(region)) {
    return true;
  }
  const separator = modelName.indexOf('.');
  const profiles = RUNTIME_MESSAGES_PROFILES.get(modelName.slice(separator + 1));
  return profiles?.includes(modelName.slice(0, separator)) ?? false;
}

// Bare Messages IDs. A null entry means the adapter has no Mantle region allowlist.
export const MANTLE_MESSAGES_REGIONS = new Map<string, readonly string[] | null>([
  ['anthropic.claude-mythos-5', ['us-east-1']],
  ['anthropic.claude-mythos-preview', ['us-east-1', 'ap-southeast-4']],
  ['anthropic.claude-fable-5', ['us-east-1', 'eu-north-1']],
  ['anthropic.claude-fable-5-1', ['us-gov-west-1']],
  ['anthropic.claude-haiku-5-5', ['us-gov-west-1']],
  ['anthropic.claude-sonnet-5-5', ['us-gov-west-1']],
  ['anthropic.claude-haiku-4-5', null],
  ['anthropic.claude-opus-5-5', null],
  ['anthropic.claude-opus-4-7', null],
  ['anthropic.claude-opus-4-8', null],
  ['anthropic.claude-opus-5', null],
  ['anthropic.claude-sonnet-5', null],
]);

export function isBedrockAnthropicMessagesModel(modelName: string): boolean {
  return MANTLE_MESSAGES_REGIONS.has(modelName) || isBedrockRuntimeMessagesModel(modelName);
}

export function isBedrockOpenAiResponsesModel(modelName: string): boolean {
  return modelName.startsWith('openai.') && !modelName.includes('gpt-oss');
}

export function isBedrockOpenAiChatModel(modelName: string): boolean {
  return BEDROCK_OPENAI_MANTLE_REGIONS.has(modelName);
}

export function isBedrockGptOssResponsesModel(modelName: string): boolean {
  return /^openai\.gpt-oss-(?:safeguard-)?(?:20b|120b)$/.test(modelName);
}

export function isBedrockOpenWeightResponsesModel(model: string): boolean {
  return isBedrockGptOssResponsesModel(model) || isBedrockGemma4Model(model);
}

export function isBedrockGrokModel(modelName: string): boolean {
  return modelName.startsWith('xai.grok-');
}

// These bare IDs used to select Runtime. Explicit selectors must stay explicit,
// and an implicit switch to Mantle must respect configured Runtime endpoints.
export function getImplicitMantleMode(model: string): 'messages' | 'responses' | undefined {
  if (model === 'anthropic.claude-haiku-4-5') {
    return 'messages';
  }
  // Safeguard remains opt-in.
  return isBedrockOpenWeightResponsesModel(model) && !model.includes('-safeguard-')
    ? 'responses'
    : undefined;
}

export function isBedrockMantleResponsesModel(modelName: string): boolean {
  return (
    isBedrockOpenAiResponsesModel(modelName) ||
    isBedrockGrokModel(modelName) ||
    isBedrockGemma4Model(modelName)
  );
}

export function requiresBedrockAnthropicMessagesModel(modelName: string): boolean {
  return (
    modelName === 'anthropic.claude-mythos-5' || modelName === 'anthropic.claude-mythos-preview'
  );
}

const EXPLICIT_MODES = new Map<string, BedrockApiMode>([
  ['completion', 'invoke'],
  ['converse', 'converse'],
  ['responses', 'responses'],
  ['mantle', 'chat'],
  ['messages', 'messages'],
]);

/** Resolve text API aliases, not model availability or regional access. */
export function getBedrockTextRoute(id: string):
  | {
      apiMode: BedrockApiMode;
      modelId: string;
    }
  | undefined {
  if (!id.startsWith('bedrock:')) {
    return undefined;
  }
  const [subtype, ...parts] = id.slice('bedrock:'.length).split(':');
  if (subtype === 'runtime') {
    const [api, ...model] = parts;
    return api === 'chat' || api === 'responses'
      ? { apiMode: api === 'chat' ? 'runtime-chat' : 'runtime-responses', modelId: model.join(':') }
      : undefined;
  }
  const explicitMode = EXPLICIT_MODES.get(subtype);
  const modelId = explicitMode ? parts.join(':') : id.slice('bedrock:'.length);
  // Only frontier and Grok accept completion/converse as legacy Responses aliases.
  if (
    (explicitMode === 'invoke' || explicitMode === 'converse' || !parts.length) &&
    (isBedrockOpenAiResponsesModel(modelId) || isBedrockGrokModel(modelId))
  ) {
    return { apiMode: 'responses', modelId };
  }
  if (explicitMode) {
    return { apiMode: explicitMode, modelId };
  }
  // Do not interpret specialized providers (kb, agents, embeddings, etc.) as text models.
  // Native model IDs may contain version colons; application profile ARNs contain several.
  if (parts.length > 0 && !subtype.includes('.') && subtype !== 'arn') {
    return undefined;
  }
  const apiMode =
    getImplicitMantleMode(modelId) ??
    (requiresBedrockAnthropicMessagesModel(modelId) ? 'messages' : 'invoke');
  return { apiMode, modelId };
}
