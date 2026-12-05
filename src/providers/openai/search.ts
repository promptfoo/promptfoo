import { hasResponseTool, type SearchConfig } from '../declaredSearchTools';

export function hasResponsesSearchTool(config?: SearchConfig): boolean {
  return hasResponseTool(config, /^web_search(?:_preview)?$/);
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
