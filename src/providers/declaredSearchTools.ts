function hasToolType(tools: unknown, pattern: RegExp): boolean {
  return (
    Array.isArray(tools) &&
    tools.some((tool) => typeof tool?.type === 'string' && pattern.test(tool.type))
  );
}

export interface SearchConfig {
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

export function hasResponseTool(config: SearchConfig | undefined, pattern: RegExp): boolean {
  const { tools, tool_choice } = { ...config, ...config?.passthrough };
  return tool_choice !== 'none' && hasToolType(tools, pattern);
}

export function hasXaiSearchTool(config?: SearchConfig): boolean {
  return hasResponseTool(config, /^web_search$/);
}
