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

export function hasAnthropicSearchTool(config?: SearchConfig): boolean {
  const choice = config?.tool_choice;
  if (
    choice === 'none' ||
    (choice && typeof choice === 'object' && 'type' in choice && choice.type === 'none')
  ) {
    return false;
  }
  return hasToolType(config?.tools, /^web_search_\d{8}$/);
}

function getResponseTools(config?: SearchConfig) {
  const { tools, tool_choice } = { ...config, ...config?.passthrough };
  return tool_choice === 'none' ? undefined : tools;
}

export function hasResponsesSearchTool(config?: SearchConfig): boolean {
  return hasToolType(getResponseTools(config), /^web_search(?:_preview)?$/);
}

export function hasXaiSearchTool(config?: SearchConfig): boolean {
  return hasToolType(getResponseTools(config), /^web_search$/);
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
