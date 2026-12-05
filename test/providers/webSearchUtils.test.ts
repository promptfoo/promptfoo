const { createLoggerModule } = await vi.hoisted(async () => import('../factories/logger'));

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadApiProvider } from '../../src/providers/index';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { OpenAiCompletionProvider } from '../../src/providers/openai/completion';
import { OpenAiEmbeddingProvider } from '../../src/providers/openai/embedding';
import { OpenAiResponsesProvider } from '../../src/providers/openai/responses';
import { OpenAiTtsProvider } from '../../src/providers/openai/tts';
import { hasWebSearchCapability, loadWebSearchProvider } from '../../src/providers/webSearchUtils';

import type { ApiProvider } from '../../src/types/index';

const createSearchConfig = <TType extends 'web_search_preview' | 'web_search'>(type: TType) => ({
  tools: [{ type }],
});

vi.mock('../../src/providers/index', { spy: true });

vi.mock('../../src/logger', () => createLoggerModule());

describe('webSearchUtils', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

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
      ['vertex:claude-sonnet-4-6', { tools: [{ type: 'web_search_20250305' }] }, true],
      ['vertex:chat:claude-sonnet-4-6', { tools: [{ type: 'web_search_20250305' }] }, true],
      ['vertex:claude-sonnet-4-6', { tools: [{ type: 'web_search_20260209' }] }, false],
      [
        'vertex:claude-sonnet-4-6',
        { tools: [{ type: 'web_search_20250305' }], tool_choice: 'none' },
        false,
      ],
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

    it('should return true for Perplexity provider', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'perplexity:sonar-pro',
      };
      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(true);
    });

    it('should return true for Perplexity provider with different model', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'perplexity:sonar',
      };
      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(true);
    });

    it('should return true for Google provider with googleSearch tool', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'google:gemini-3.8-flash',
        config: {
          tools: [{ googleSearch: {} }],
        },
      };
      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(true);
    });

    it('should return false for Google provider without googleSearch tool', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'google:gemini-3.8-flash',
        config: {
          tools: [{ codeExecution: {} }],
        },
      };
      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(false);
    });

    it('should return true for Vertex provider with googleSearch tool', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'vertex:gemini-3.8-flash',
        config: {
          tools: [{ googleSearch: {} }],
        },
      };
      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(true);
    });

    it('should return true for xAI provider with search_parameters mode on', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'xai:grok-4-1-fast-reasoning',
        config: {
          search_parameters: { mode: 'on' },
        },
      };
      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(true);
    });

    it('should return true for xAI Responses provider with web_search tool', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'xai:responses:grok-4.3',
        config: createSearchConfig('web_search'),
      };
      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(true);
    });

    it('should return false for xAI chat provider with Responses-only web_search tool', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'xai:grok-4.3',
        config: createSearchConfig('web_search'),
      };

      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(false);
    });

    it('should return false for xAI provider without search_parameters', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'xai:grok-4-1-fast-reasoning',
        config: {},
      };
      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(false);
    });

    it('should return false for xAI provider with search_parameters mode off', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'xai:grok-4-1-fast-reasoning',
        config: {
          search_parameters: { mode: 'off' },
        },
      };
      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(false);
    });

    it('should return true for OpenAI responses provider with web_search_preview tool', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'openai:responses:gpt-6-sol',
        config: createSearchConfig('web_search_preview'),
      };
      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(true);
    });

    it('should return true for OpenAI responses provider with the current web_search tool', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'openai:responses:gpt-6-sol',
        config: createSearchConfig('web_search'),
      };
      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(true);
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

    it('should return false for a generic OpenAI provider whose id omits the responses prefix', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'openai:gpt-4.1',
        config: createSearchConfig('web_search_preview'),
      };

      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(false);
    });

    it('should return true for Codex SDK with live web search enabled', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'openai:codex-sdk',
        config: {
          web_search_mode: 'live',
        },
      };
      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(true);
    });

    it('should return true for Codex SDK with cached web search enabled', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'openai:codex-sdk',
        config: {
          web_search_mode: 'cached',
        },
      };
      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(true);
    });

    it('should return true for Codex SDK with web_search_enabled set', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'openai:codex:gpt-5.4',
        config: {
          web_search_enabled: true,
        },
      };
      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(true);
    });

    it('should return false for Codex SDK when web search is disabled', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'openai:codex-sdk',
        config: {
          web_search_mode: 'disabled',
        },
      };
      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(false);
    });

    it('should return false for provider IDs that only contain openai:codex later in the ID', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'custom:openai:codex-sdk',
        config: {
          web_search_mode: 'live',
        },
      };
      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(false);
    });

    it('should return false for OpenAI responses provider without web_search_preview', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'openai:responses:gpt-6-sol',
        config: {
          tools: [{ type: 'code_interpreter' }],
        },
      };
      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(false);
    });

    it('should return false for OpenAI chat provider (not responses)', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'openai:chat:gpt-4',
        config: createSearchConfig('web_search_preview'),
      };
      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(false);
    });

    it.each(['web_search_20250305', 'web_search_20260209', 'web_search_20260318'])(
      'should return true for Anthropic provider with the %s tool',
      (toolType) => {
        const provider: Partial<ApiProvider> = {
          id: () => 'anthropic:messages:claude-opus-5',
          config: {
            tools: [{ type: toolType, name: 'web_search', max_uses: 5 }],
          },
        };
        expect(hasWebSearchCapability(provider as ApiProvider)).toBe(true);
      },
    );

    it.each([
      'web_search',
      'web_search_',
      'web_search_preview',
      'web_search_2026020',
      'web_search_202602099',
      'web_search_20260209_extra',
      undefined,
      null,
    ])('should reject invalid Anthropic web search tool type %s', (toolType) => {
      const provider: Partial<ApiProvider> = {
        id: () => 'anthropic:messages:claude-opus-5',
        config: {
          tools: [{ type: toolType, name: 'web_search' }],
        },
      };

      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(false);
    });

    it('should return false for Anthropic provider without web_search tool', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'anthropic:messages:claude-opus-4-6',
        config: {
          tools: [{ type: 'computer_use' }],
        },
      };
      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(false);
    });

    it('should return false for Anthropic provider without config', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'anthropic:messages:claude-opus-4-6',
      };
      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(false);
    });

    it('should return false for provider with no tools configured', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'openai:responses:gpt-6-sol',
        config: {},
      };
      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(false);
    });

    it('should return false for unknown provider', () => {
      const provider: Partial<ApiProvider> = {
        id: () => 'custom:my-model',
        config: {},
      };
      expect(hasWebSearchCapability(provider as ApiProvider)).toBe(false);
    });
  });

  describe('loadWebSearchProvider', () => {
    const mockLoadApiProvider = vi.mocked(loadApiProvider);
    it('should return null when no providers can be loaded', async () => {
      mockLoadApiProvider.mockRejectedValue(new Error('API key not found'));

      const result = await loadWebSearchProvider();

      expect(result).toBeNull();
    });

    it('should skip loaded providers whose id function throws', async () => {
      const malformedProvider: Partial<ApiProvider> = {
        id: () => {
          throw new Error('bad provider id');
        },
        config: createSearchConfig('web_search_preview'),
      };
      mockLoadApiProvider
        .mockResolvedValueOnce(malformedProvider as ApiProvider)
        .mockRejectedValue(new Error('API key not found'));

      const result = await loadWebSearchProvider(false);

      expect(result).toBeNull();
    });

    it.each([undefined, false])('prefers OpenAI when preferAnthropic is %s', async (preference) => {
      const provider = await loadWebSearchProvider(preference);
      expect(provider).toBeInstanceOf(OpenAiResponsesProvider);
      expect(mockLoadApiProvider).toHaveBeenCalledTimes(1);
    });

    const candidates = [
      {
        id: 'anthropic:messages:claude-opus-5-5',
        tool: { type: 'web_search_20260209', name: 'web_search', max_uses: 5 },
      },
      { id: 'openai:responses:gpt-6-sol', tool: { type: 'web_search' } },
      { id: 'perplexity:sonar-pro' },
      { id: 'google:gemini-3.8-flash', tool: { googleSearch: {} } },
      { id: 'vertex:gemini-3.8-flash', tool: { googleSearch: {} } },
      { id: 'xai:responses:grok-4.3', tool: { type: 'web_search' } },
    ];

    it.each(candidates)('stops at $id when earlier search providers fail', async ({ id, tool }) => {
      const index = candidates.findIndex((candidate) => candidate.id === id);
      for (let i = 0; i < index; i++) {
        mockLoadApiProvider.mockRejectedValueOnce(new Error('Provider unavailable'));
      }

      const provider = await loadWebSearchProvider(true);

      expect(hasWebSearchCapability(provider)).toBe(true);
      expect(mockLoadApiProvider).toHaveBeenCalledTimes(index + 1);
      if (tool) {
        expect(mockLoadApiProvider).toHaveBeenLastCalledWith(id, {
          options: { config: { tools: [tool] } },
        });
      } else {
        expect(mockLoadApiProvider).toHaveBeenLastCalledWith(id);
      }
    });
  });
});
