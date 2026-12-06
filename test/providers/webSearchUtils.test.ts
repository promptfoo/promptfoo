import { describe, expect, it, vi } from 'vitest';
import { loadApiProvider } from '../../src/providers/index';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { OpenAiCompletionProvider } from '../../src/providers/openai/completion';
import { OpenAiEmbeddingProvider } from '../../src/providers/openai/embedding';
import { OpenAiResponsesProvider } from '../../src/providers/openai/responses';
import { OpenAiTtsProvider } from '../../src/providers/openai/tts';
import { hasWebSearchCapability } from '../../src/providers/webSearchUtils';

import type { ApiProvider } from '../../src/types/index';

const createSearchConfig = <TType extends 'web_search_preview' | 'web_search'>(type: TType) => ({
  tools: [{ type }],
});

const claudeSearch = { tools: [{ type: 'web_search_20250305' }] };

describe('hasWebSearchCapability', () => {
  it('should return false for null provider', () => {
    expect(hasWebSearchCapability(null)).toBe(false);
  });

  it('should return false for undefined provider', () => {
    expect(hasWebSearchCapability(undefined)).toBe(false);
  });

  it('should return false for provider-like values without an id function', () => {
    expect(hasWebSearchCapability('openai:responses:gpt-6-sol' as any)).toBe(false);
    expect(hasWebSearchCapability({ id: 'openai:responses:gpt-6-sol' } as any)).toBe(false);
  });

  it('should return false when a provider id function throws', () => {
    const provider: Partial<ApiProvider> = {
      id: () => {
        throw new Error('bad provider id');
      },
      config: createSearchConfig('web_search_preview'),
    };

    expect(hasWebSearchCapability(provider as ApiProvider)).toBe(false);
  });

  it.each([
    [
      'anthropic:claude-sonnet-5',
      { tools: [{ type: 'web_search_20260209', name: 'web_search' }] },
      true,
    ],
    ['vertex:gemini-3.8-flash', { tools: [{ google_search: {} }] }, true],
    ['vertex:claude-sonnet-4-6', claudeSearch, true],
    ['vertex:chat:claude-sonnet-4-6', claudeSearch, true],
    ['vertex:claude-sonnet-4-6', { tools: [{ type: 'web_search_20260209' }] }, false],
    ['vertex:claude-sonnet-4-6', { ...claudeSearch, tool_choice: 'none' }, false],
    ['vertex:claude-sonnet-4-6', { tools: [{ googleSearch: {} }] }, false],
    ['palm:gemini-3.8-flash', { passthrough: { tools: [{ googleSearch: {} }] } }, true],
    [
      'google:interactions:gemini-4-argon',
      { passthrough: { tools: [{ type: 'google_search' }] } },
      true,
    ],
    ['google:interactions:gemini-4-argon', { tools: [{ google_search: {} }] }, false],
    ['google:gemini-3.8-flash', { tools: [{ type: 'web_search' }] }, false],
    ['openai:chat:gpt-4o', { tools: [{ type: 'web_search' }] }, false],
    ['openai:responses:gpt-5.5', { tools: [{ type: 'web_search_2025_08_26' }] }, true],
    ['openai:responses:gpt-5.5', { tools: [{ type: 'web_search_preview_2025_03_11' }] }, true],
    [
      'anthropic:claude-sonnet-5',
      { extra_body: { tools: [{ type: 'web_search_20260209' }] } },
      true,
    ],
    [
      'openai:responses:gpt-5.5',
      { tools: [{ type: 'web_search' }], passthrough: { tools: [] } },
      false,
    ],
    ['openrouter:perplexity/sonar-pro', {}, true],
    ['openai:responses:gpt-5.5', { tools: [{ type: 'web_search' }], tool_choice: 'none' }, false],
    [
      'anthropic:claude-sonnet-5',
      { tools: [{ type: 'web_search_20260209' }], tool_choice: { type: 'none' } },
      false,
    ],
    ['xai:grok-4.3', { search_parameters: { mode: 'on' } }, true],
    ['xai:responses:grok-4.3', { tools: [{ type: 'web_search' }] }, true],
  ])('recognizes search on aliased %s with config %j as %s', async (id, config, expected) => {
    const provider = await loadApiProvider(id, {
      options: { id: 'openai:responses:grader', config },
    });
    expect(hasWebSearchCapability(provider)).toBe(expected);
  });

  // Custom adapters can keep the older route-based inference or override it explicitly.
  it.each([
    ['perplexity:sonar-pro', {}, true],
    ['perplexity:sonar', {}, true],
    ['google:gemini-3.8-flash', { tools: [{ googleSearch: {} }] }, true],
    ['google:gemini-3.8-flash', { tools: [{ codeExecution: {} }] }, false],
    ['vertex:gemini-3.8-flash', { tools: [{ googleSearch: {} }] }, true],
    ['xai:grok-4-1-fast-reasoning', { search_parameters: { mode: 'on' } }, true],
    ['xai:grok-4-1-fast-reasoning', { search_parameters: { mode: 'off' } }, false],
    ['xai:grok-4-1-fast-reasoning', {}, false],
    ['xai:responses:grok-4.3', createSearchConfig('web_search'), true],
    ['xai:grok-4.3', createSearchConfig('web_search'), false],
    ['openai:responses:gpt-6-sol', createSearchConfig('web_search_preview'), true],
    ['openai:responses:gpt-6-sol', createSearchConfig('web_search'), true],
    ['openai:responses:gpt-6-sol', { tools: [{ type: 'code_interpreter' }] }, false],
    ['openai:responses:gpt-6-sol', {}, false],
    ['openai:gpt-4.1', createSearchConfig('web_search_preview'), false],
    ['openai:chat:gpt-4', createSearchConfig('web_search_preview'), false],
    ['openai:codex-sdk', { web_search_mode: 'live' }, true],
    ['openai:codex-sdk', { web_search_mode: 'cached' }, true],
    ['openai:codex-sdk', { web_search_mode: 'disabled' }, false],
    ['openai:codex:gpt-5.4', { web_search_enabled: true }, true],
    ['custom:openai:codex-sdk', { web_search_mode: 'live' }, false],
    ['anthropic:messages:claude-opus-4-6', { tools: [{ type: 'computer_use' }] }, false],
    ['anthropic:messages:claude-opus-4-6', undefined, false],
    ['custom:my-model', {}, false],
  ])('infers search on %s with config %j as %s', (id, config, expected) => {
    expect(
      hasWebSearchCapability({ id: () => id, config, callApi: vi.fn<ApiProvider['callApi']>() }),
    ).toBe(expected);
  });

  it.each([
    'openai:chat:gpt-5-search-api',
    'openai:chat:gpt-5-search-api-2025-10-14',
    'openai:chat:gpt-4o-search-preview',
    'openai:chat:gpt-4o-mini-search-preview-2025-03-11',
  ])('should return true for built-in OpenAI Chat Completions search model %s', (id) => {
    expect(hasWebSearchCapability({ id: () => id, config: {} } as ApiProvider)).toBe(true);
  });

  it('should detect a real OpenAI Chat search provider with a custom API base URL', () => {
    const provider = new OpenAiChatCompletionProvider('gpt-5-search-api', {
      config: { apiBaseUrl: 'https://gateway.example/v1' },
    });

    expect(provider.id()).toBe('gpt-5-search-api');
    expect(hasWebSearchCapability(provider)).toBe(true);
  });

  it('should detect an OpenAI Chat search provider with a configured ID alias', () => {
    const provider = new OpenAiChatCompletionProvider('gpt-5-search-api', {
      id: 'search-grader',
    });

    expect(provider.id()).toBe('search-grader');
    expect(hasWebSearchCapability(provider)).toBe(true);
  });

  it('should detect an OpenAI Chat search model supplied through passthrough', () => {
    const provider = new OpenAiChatCompletionProvider('gpt-4.1', {
      id: 'search-grader',
      config: { passthrough: { model: 'gpt-5-search-api' } },
    });

    expect(hasWebSearchCapability(provider)).toBe(true);
  });

  it.each([
    'openai/gpt-5-search-api',
    'openai/gpt-5-search-api-2025-10-14',
    'github/openai/gpt-4o-mini-search-preview-2025-03-11',
  ])('should detect a vendor-prefixed OpenAI Chat search model %s', (model) => {
    const provider = new OpenAiChatCompletionProvider(model, {
      id: 'search-grader',
      config: { apiBaseUrl: 'https://gateway.example/v1' },
    });

    expect(hasWebSearchCapability(provider)).toBe(true);
  });

  it('should return true for a real OpenAI Responses provider whose id omits the responses prefix', () => {
    const provider = new OpenAiResponsesProvider('gpt-6-sol', {
      config: createSearchConfig('web_search_preview'),
    });

    expect(provider.id()).toBe('openai:gpt-6-sol');
    expect(hasWebSearchCapability(provider)).toBe(true);
  });

  it('should not treat a Responses provider using a Chat-only search model as search-capable', () => {
    const provider = new OpenAiResponsesProvider('gpt-5-search-api', {
      config: { apiKey: 'test-key' },
    });

    expect(hasWebSearchCapability(provider)).toBe(false);
  });

  it.each([
    new OpenAiCompletionProvider('gpt-5-search-api'),
    new OpenAiEmbeddingProvider('gpt-4o-search-preview'),
    new OpenAiTtsProvider('gpt-4o-mini-search-preview-2025-03-11'),
  ])('should not treat non-Chat OpenAI providers as built-in search models', (provider) => {
    expect(hasWebSearchCapability(provider)).toBe(false);
  });

  it.each([
    ['web_search_20250305', true],
    ['web_search_20260209', true],
    ['web_search_20260318', true],
    ['web_search', false],
    ['web_search_', false],
    ['web_search_preview', false],
    ['web_search_2026020', false],
    ['web_search_202602099', false],
    ['web_search_20260209_extra', false],
    [undefined, false],
    [null, false],
  ])('recognizes Anthropic search tool %s as %s', (type, expected) => {
    const provider = {
      id: () => 'anthropic:messages:claude-opus-5',
      config: { tools: [{ type, name: 'web_search' }] },
      callApi: vi.fn<ApiProvider['callApi']>(),
    };
    expect(hasWebSearchCapability(provider)).toBe(expected);
  });
});
