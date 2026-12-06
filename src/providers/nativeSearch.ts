function hasToolType(tools: unknown, pattern: RegExp): boolean {
  return (
    Array.isArray(tools) &&
    tools.some((tool) => typeof tool?.type === 'string' && pattern.test(tool.type))
  );
}

interface SearchConfig {
  tools?: unknown;
  tool_choice?: unknown;
  passthrough?: object;
}

export function hasAnthropicSearchTool(
  config?: SearchConfig,
  pattern = /^web_search_\d{8}$/,
): boolean {
  const choice = config?.tool_choice;
  if (
    choice === 'none' ||
    (choice && typeof choice === 'object' && 'type' in choice && choice.type === 'none')
  ) {
    return false;
  }
  return hasToolType(config?.tools, pattern);
}

export function getOpenAiSearchToolType(tools: unknown) {
  if (hasToolType(tools, /^web_search(?:_2025_08_26)?$/)) {
    return 'web_search';
  }
  if (hasToolType(tools, /^web_search_preview(?:_2025_03_11)?$/)) {
    return 'web_search_preview';
  }
  return undefined;
}

export function hasResponsesSearchTool(config?: SearchConfig, system = 'openai'): boolean {
  const { tools, tool_choice } = { ...config, ...config?.passthrough };
  return (
    tool_choice !== 'none' &&
    (system === 'xai'
      ? hasToolType(tools, /^web_search$/)
      : Boolean(getOpenAiSearchToolType(tools)))
  );
}

export function isChatSearchModel(model: string, passthrough?: object): boolean {
  const override = passthrough && 'model' in passthrough ? passthrough.model : undefined;
  return /(?:^|[/:])(?:perplexity[/:]sonar|gpt-5-search-api|gpt-4o(?:-mini)?-search-preview)(?:-|$)/.test(
    typeof override === 'string' ? override : model,
  );
}

export function isCodexSearchEnabled(config?: {
  web_search_mode?: string;
  web_search_enabled?: boolean;
}): boolean {
  return (
    config?.web_search_mode === 'live' ||
    config?.web_search_mode === 'cached' ||
    config?.web_search_enabled === true
  );
}
