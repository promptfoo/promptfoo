const REASONING_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const UNKNOWN_PERSISTED_EFFORT = Symbol('unknown persisted effort');
const COMPACTED_EFFORT = Symbol('effort before compaction');

const MODEL_LABELS = {
  astra: 'GPT-6 Astra',
  sol: 'GPT-6 Sol',
  luna: 'GPT-6 Luna',
  '6-cyber': 'GPT-6 Cyber',
  '6.1-sol': 'GPT-6.1 Sol',
  '6.1-terra': 'GPT-6.1 Terra',
  '6.2-astra': 'GPT-6.2 Astra',
  '6.2-cyber': 'GPT-6.2 Cyber',
  '6.2-sol': 'GPT-6.2 Sol',
  '6.3-astra': 'GPT-6.3 Astra',
  '6.3-astra-healthcare': 'GPT-6.3 Astra Healthcare',
} as const;

type Gpt6Variant = keyof typeof MODEL_LABELS;
type Gpt6Reasoning =
  | { effort?: unknown; enabled?: unknown; mode?: unknown; experimental?: unknown }
  | null
  | undefined;

function getGpt6BaseModelName(modelName: string): string {
  const model = modelName.slice(modelName.lastIndexOf('/') + 1);
  const [name, fineTuneBase] = model.split(':', 2);
  return name === 'ft' ? (fineTuneBase ?? '') : (name ?? '');
}

// Only these Daybreak variants share the base model's profiles, capabilities and prices.
// https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrockFoundationModels/current/index.csv
// Normalize for lookups, never for requests.
export function normalizeGpt6DaybreakAlias(id: string): string {
  return id.replace(/(^|\.)gpt-daybreak-blue-6-(sol|luna)$/, '$1gpt-6-$2');
}

export function getGpt6Variant(modelName: unknown): Gpt6Variant | undefined {
  if (typeof modelName !== 'string') {
    return undefined;
  }
  const baseModel = normalizeGpt6DaybreakAlias(getGpt6BaseModelName(modelName));
  const versioned =
    /(?:^|[.-])gpt-(6-cyber|6\.1-(?:sol|terra)|6\.2-(?:astra|cyber|sol)|6\.3-astra(?:-healthcare)?)(?:[-:]|$)/.exec(
      baseModel,
    );
  const variant =
    versioned?.[1] ?? /(?:^|[.-])gpt-6-(astra|sol|luna)(?:[-:]|$)/.exec(baseModel)?.[1];
  return variant as Gpt6Variant | undefined;
}

export function isGpt62Or63(variant: Gpt6Variant | undefined): boolean {
  return variant !== undefined && (variant.startsWith('6.2-') || variant.startsWith('6.3-'));
}

export function isGpt6Model(modelName: unknown): boolean {
  if (typeof modelName !== 'string') {
    return false;
  }
  const baseModel = getGpt6BaseModelName(modelName);
  return getGpt6Variant(baseModel) !== undefined || /(?:^|[/-])gpt-6(?:[.-]|$)/.test(baseModel);
}

type ReasoningConfig = { reasoning?: unknown; reasoning_effort?: unknown; passthrough?: unknown };

function getObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function firstDefined(...values: unknown[]): unknown {
  return values.find((value) => value !== undefined);
}

type ChatOutputCapConfig = {
  max_tokens?: number | null;
  max_completion_tokens?: number | null;
  passthrough?: unknown;
};

function getGpt6ChatOutputCap(config: ChatOutputCapConfig | undefined, isOpenRouter: boolean) {
  const passthrough = getObject(config?.passthrough) as
    | Omit<ChatOutputCapConfig, 'passthrough'>
    | undefined;
  return [
    passthrough?.max_completion_tokens,
    ...(isOpenRouter
      ? [passthrough?.max_tokens, config?.max_completion_tokens]
      : [config?.max_completion_tokens, passthrough?.max_tokens]),
    config?.max_tokens,
  ].find((value) => value !== undefined);
}

export function resolveGpt6ChatOutputCap(
  providerConfig: ChatOutputCapConfig,
  promptConfig: ChatOutputCapConfig | undefined,
  isOpenRouter: boolean,
  environment: { maxCompletionTokens?: number; maxTokens?: number },
): number | undefined {
  const cap = [
    getGpt6ChatOutputCap(promptConfig, isOpenRouter),
    getGpt6ChatOutputCap(providerConfig, isOpenRouter),
    environment.maxCompletionTokens,
    environment.maxTokens,
  ].find((value) => value !== undefined);
  return cap ?? undefined;
}

export function getGpt6ChatReasoningEffort(
  providerConfig: ReasoningConfig,
  promptConfig: ReasoningConfig | undefined,
  render: (value: unknown) => unknown,
): unknown {
  const candidates = [
    promptConfig?.reasoning_effort,
    getObject(promptConfig?.passthrough)?.reasoning_effort,
    providerConfig.reasoning_effort,
    getObject(providerConfig.passthrough)?.reasoning_effort,
  ];
  for (const candidate of candidates) {
    if (candidate !== undefined) {
      const effort = render(candidate);
      if (effort !== undefined) {
        return effort;
      }
    }
  }
  return undefined;
}

function renderResponsesReasoning(
  value: unknown,
  render: (value: unknown) => unknown,
  resolveEffort: boolean,
): unknown {
  const object = getObject(value);
  if (!resolveEffort && object) {
    const { effort: _effort, ...options } = object;
    return render(options);
  }
  const result = render(value);
  const renderedObject = getObject(result);
  if (!resolveEffort && renderedObject) {
    const { effort: _effort, ...options } = renderedObject;
    return options;
  }
  return result;
}

type ReasoningSource = 'GPT-6 Responses' | 'OpenAI shorthand';

function getResponsesReasoning(
  source: ReasoningSource,
  config: ReasoningConfig | undefined,
  render: (value: unknown) => unknown,
  resolveEffort = true,
) {
  const typed = renderResponsesReasoning(config?.reasoning, render, resolveEffort);
  const typedEffort = typed === null ? null : getObject(typed)?.effort;
  const passthrough = renderResponsesReasoning(
    getObject(config?.passthrough)?.reasoning,
    render,
    resolveEffort && typedEffort === undefined,
  );
  for (const value of [typed, passthrough]) {
    if (value != null && !getObject(value)) {
      throw new Error(`${source} reasoning must be an object or null. Use { effort: low }.`);
    }
  }
  const options = { ...getObject(passthrough), ...getObject(typed) };
  const nestedEffort = firstDefined(
    typedEffort,
    passthrough === null ? null : getObject(passthrough)?.effort,
  );
  const flatEffort =
    source === 'OpenAI shorthand' && config?.reasoning_effort === undefined
      ? getObject(config?.passthrough)?.reasoning_effort
      : config?.reasoning_effort;
  const effort = nestedEffort === undefined && resolveEffort ? render(flatEffort) : nestedEffort;
  return { options, effort, clearOptions: typed === null || passthrough === null };
}

function getScopedOpenAiReasoning(
  source: ReasoningSource,
  providerConfig: ReasoningConfig,
  promptConfig: ReasoningConfig | undefined,
  render: (value: unknown) => unknown,
): Record<string, unknown> | undefined {
  const prompt = getResponsesReasoning(source, promptConfig, render);
  const provider = prompt.clearOptions
    ? undefined
    : getResponsesReasoning(source, providerConfig, render, prompt.effort === undefined);
  const options = { ...provider?.options, ...prompt.options };
  const effort = firstDefined(prompt.effort, provider?.effort);
  if (effort === null) {
    delete options.effort;
  } else if (effort !== undefined) {
    options.effort = effort;
  }
  return Object.keys(options).length ? options : undefined;
}

export const getGpt6ResponsesReasoning = getScopedOpenAiReasoning.bind(null, 'GPT-6 Responses');
export const getShorthandReasoning = getScopedOpenAiReasoning.bind(null, 'OpenAI shorthand');

function normalizeReasoning(body: Record<string, unknown>): Gpt6Reasoning {
  if (body.reasoning_effort == null || body.reasoning_effort === '') {
    delete body.reasoning_effort;
  }
  const reasoning = body.reasoning as Gpt6Reasoning;
  if (reasoning?.effort !== null && reasoning?.effort !== '') {
    return reasoning;
  }

  const normalizedReasoning = { ...reasoning };
  delete normalizedReasoning.effort;
  if (Object.keys(normalizedReasoning).length > 0) {
    body.reasoning = normalizedReasoning;
  } else {
    delete body.reasoning;
  }
  return body.reasoning as Gpt6Reasoning;
}

function getResponsesEffortUpdates(input: unknown): unknown[] {
  if (!Array.isArray(input)) {
    return [];
  }

  const efforts: unknown[] = [];
  for (const item of input) {
    if (
      typeof item?.id === 'string' &&
      (item.type === 'item_reference' ||
        (item.type == null && Object.keys(item).every((key) => key === 'id' || key === 'type')))
    ) {
      efforts.push(UNKNOWN_PERSISTED_EFFORT);
      continue;
    }
    if (item?.type === 'compaction') {
      efforts.push(COMPACTED_EFFORT);
      continue;
    }
    if (item?.type === 'configuration_update') {
      const effort = item.reasoning?.effort;
      if (effort != null && effort !== '') {
        efforts.push(effort);
      }
    }
  }
  return efforts;
}

function getOpenRouterChatEffortUpdates(messages: unknown): unknown[] {
  if (!Array.isArray(messages)) {
    return [];
  }

  const efforts: unknown[] = [];
  for (const message of messages) {
    if ((message?.role === 'system' || message?.role === 'developer') && message.content === '') {
      const effort = message.configuration_update?.reasoning?.effort;
      if (effort != null && effort !== '') {
        efforts.push(effort);
      }
    }
  }
  return efforts;
}

function supportsReasoningNone(variant: Gpt6Variant): boolean {
  return (
    variant === 'sol' || variant === 'luna' || variant === '6.1-terra' || variant === '6-cyber'
  );
}

function validateReasoningEffort(effort: unknown, variant: Gpt6Variant, modelLabel: string): void {
  const supportsNone = supportsReasoningNone(variant);
  if (
    effort == null ||
    effort === '' ||
    (typeof effort === 'string' &&
      (REASONING_EFFORTS.has(effort) || (supportsNone && effort === 'none')))
  ) {
    return;
  }

  throw new Error(
    supportsNone
      ? `${modelLabel} supports reasoning effort none, low, medium, high, xhigh, or max.`
      : `${modelLabel} supports reasoning effort low, medium, high, xhigh, or max. Use low instead of none or minimal.`,
  );
}

function validateChatTools(
  body: Record<string, unknown>,
  variant: Gpt6Variant,
  modelLabel: string,
  effort: unknown,
  allowChatTools: boolean,
): void {
  if (variant !== 'astra') {
    for (const key of ['tools', 'functions']) {
      const value = body[key];
      if (Array.isArray(value) && value.length === 0) {
        delete body[key];
      }
    }
  }
  if (
    allowChatTools ||
    !['tools', 'tool_choice', 'functions', 'function_call'].some((key) => body[key] != null)
  ) {
    return;
  }

  if (variant !== 'sol' && variant !== 'luna') {
    const model = variant === 'astra' ? 'gpt-6-astra' : `gpt-${variant}`;
    throw new Error(
      `${modelLabel} tool calling requires the Responses API. Use openai:responses:${model} or azure:responses:<deployment>.`,
    );
  }
  for (const [selector, definitions] of [
    ['tool_choice', 'tools'],
    ['function_call', 'functions'],
  ]) {
    if (body[selector] != null && body[definitions] == null) {
      throw new Error(
        `${modelLabel} Chat Completions ${selector} requires a non-empty ${definitions} list. Omit ${selector} when no ${definitions} are configured.`,
      );
    }
  }
  if (effort !== 'none') {
    throw new Error(
      `${modelLabel} Chat Completions function calling requires reasoning_effort: none. Set reasoning_effort to none or use openai:responses:gpt-6-${variant}.`,
    );
  }
}

function getSamplingEffort(
  body: Record<string, unknown>,
  api: 'chat' | 'responses',
  effort: unknown,
  variant: Gpt6Variant,
  modelLabel: string,
  isOpenRouter: boolean,
  supportsPersistedEffortUpdates: boolean,
): unknown {
  if (
    (api === 'chat' && !isOpenRouter) ||
    (api === 'responses' && !supportsPersistedEffortUpdates)
  ) {
    return effort;
  }
  const updates =
    api === 'chat'
      ? getOpenRouterChatEffortUpdates(body.messages)
      : getResponsesEffortUpdates(body.input);
  for (const update of updates) {
    if (update !== UNKNOWN_PERSISTED_EFFORT && update !== COMPACTED_EFFORT) {
      validateReasoningEffort(update, variant, modelLabel);
    }
  }
  if (updates.length) {
    const latest = updates[updates.length - 1];
    return latest === COMPACTED_EFFORT ? effort : latest;
  }
  // A linked response or stored conversation can carry an effort we cannot see locally.
  if (api === 'responses' && (body.previous_response_id || body.conversation)) {
    return UNKNOWN_PERSISTED_EFFORT;
  }
  return effort;
}

function validateGpt63AstraOptions(body: Record<string, unknown>, reasoning: Gpt6Reasoning): void {
  if (reasoning?.mode === 'pro') {
    throw new Error(
      'GPT-6.3 Astra does not support Pro mode. Omit reasoning.mode or use standard.',
    );
  }
  if (body.service_tier === 'ultrafast') {
    throw new Error(
      'GPT-6.3 Astra does not support Ultrafast mode. Use service_tier: fast or omit service_tier.',
    );
  }
  const persistent = getObject(reasoning?.experimental)?.persistent;
  if (persistent == null) {
    return;
  }
  if (reasoning?.effort !== undefined) {
    throw new Error(
      'GPT-6.3 Astra persistent reasoning requires omitting reasoning.effort and reasoning_effort.',
    );
  }
  if (getObject(persistent)?.deadline !== '24h') {
    throw new Error('GPT-6.3 Astra requires reasoning.experimental.persistent.deadline to be 24h.');
  }
  if (!Array.isArray(body.tools) || !body.tools.some((tool) => tool?.type === 'clock')) {
    throw new Error('GPT-6.3 Astra persistent reasoning requires the clock tool.');
  }
}

/** Apply GPT-6 request restrictions after config and passthrough have been merged. */
export function applyGpt6RequestRules(
  body: Record<string, unknown>,
  modelName: unknown,
  api: 'chat' | 'responses',
  options: {
    isOpenRouter?: boolean;
    isAzure?: boolean;
    bridgesGptChatTools?: boolean;
    defaultResponsesTemperature?: number;
    supportsPersistedEffortUpdates?: boolean;
  } = {},
): void {
  const variant = getGpt6Variant(modelName);
  if (!variant) {
    return;
  }
  const modelLabel = MODEL_LABELS[variant];

  const reasoning = normalizeReasoning(body);
  if (api === 'responses' && body.reasoning_effort !== undefined) {
    throw new Error(
      `${modelLabel} Responses requests use reasoning.effort. Configure reasoning or reasoning_effort instead of passthrough.reasoning_effort.`,
    );
  }
  if (api === 'chat' && variant !== 'astra' && !options.isOpenRouter && body.reasoning != null) {
    throw new Error(
      `${modelLabel} Chat Completions requests use reasoning_effort. Configure reasoning_effort instead of passthrough.reasoning.`,
    );
  }
  const effort =
    api === 'chat'
      ? (body.reasoning_effort ??
        reasoning?.effort ??
        (options.isOpenRouter && reasoning?.enabled === false ? 'none' : undefined))
      : reasoning?.effort;
  validateReasoningEffort(effort, variant, modelLabel);

  if (variant.startsWith('6.3-astra') && !options.isOpenRouter) {
    validateGpt63AstraOptions(body, reasoning);
  }

  if (api === 'chat') {
    if (options.isAzure && isGpt62Or63(variant)) {
      delete body.presence_penalty;
      delete body.frequency_penalty;
      delete body.logit_bias;
    }
    const allowChatTools =
      !!options.isOpenRouter || (!!options.bridgesGptChatTools && isGpt62Or63(variant));
    validateChatTools(body, variant, modelLabel, effort, allowChatTools);
  }
  const samplingEffort = getSamplingEffort(
    body,
    api,
    effort,
    variant,
    modelLabel,
    options.isOpenRouter ?? false,
    (options.supportsPersistedEffortUpdates ?? true) &&
      reasoning?.mode !== 'pro' &&
      getObject(body.multi_agent)?.enabled !== true,
  );
  if (
    api === 'responses' &&
    samplingEffort === 'none' &&
    !Object.prototype.hasOwnProperty.call(body, 'temperature') &&
    options.defaultResponsesTemperature !== undefined
  ) {
    body.temperature = options.defaultResponsesTemperature;
  }

  applyGpt6SamplingRules(body, variant, samplingEffort);
  delete body.max_tokens;
  delete body[api === 'chat' ? 'max_output_tokens' : 'max_completion_tokens'];
}

export function applyGpt6SamplingRules(
  body: Record<string, unknown>,
  variant: Gpt6Variant,
  samplingEffort: unknown,
): void {
  if (
    !supportsReasoningNone(variant) ||
    (samplingEffort !== UNKNOWN_PERSISTED_EFFORT && samplingEffort !== 'none')
  ) {
    for (const key of ['temperature', 'top_p', 'logprobs', 'top_logprobs']) {
      delete body[key];
    }
    if (Array.isArray(body.include)) {
      body.include = body.include.filter((item) => item !== 'message.output_text.logprobs');
    }
  }
}
