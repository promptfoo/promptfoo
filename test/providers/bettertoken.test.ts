import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BetterTokenImageProvider,
  createBetterTokenProvider,
} from '../../src/providers/bettertoken';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { OpenAiCompletionProvider } from '../../src/providers/openai/completion';
import { OpenAiEmbeddingProvider } from '../../src/providers/openai/embedding';

describe('BetterToken provider', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('routes chat, completion, embedding, image, and default prefixes', () => {
    expect(createBetterTokenProvider('bettertoken:chat:gpt-4o-mini')).toBeInstanceOf(
      OpenAiChatCompletionProvider,
    );
    expect(createBetterTokenProvider('bettertoken:completion:gpt-4o-mini')).toBeInstanceOf(
      OpenAiCompletionProvider,
    );
    expect(
      createBetterTokenProvider('bettertoken:embedding:text-embedding-3-small'),
    ).toBeInstanceOf(OpenAiEmbeddingProvider);
    expect(createBetterTokenProvider('bettertoken:image:dall-e-3')).toBeInstanceOf(
      BetterTokenImageProvider,
    );
    expect(createBetterTokenProvider('bettertoken:gpt-4o-mini')).toBeInstanceOf(
      OpenAiChatCompletionProvider,
    );
  });

  it('keeps ambient OpenAI organizations out of direct image requests', () => {
    vi.stubEnv('OPENAI_ORGANIZATION', 'ambient-org');
    const image = new BetterTokenImageProvider('dall-e-3');
    expect(new Headers(image.getOpenAiRequestHeaders()).has('openai-organization')).toBe(false);
  });

  it.each(['chat:gpt-4o-mini', 'image:dall-e-3'])(
    'preserves a deliberately configured organization for %s',
    (model) => {
      const provider = createBetterTokenProvider(`bettertoken:${model}`, {
        config: { organization: 'explicit-org' },
      });
      expect(new Headers(provider.getOpenAiRequestHeaders()).get('openai-organization')).toBe(
        'explicit-org',
      );
    },
  );

  it('preserves explicit empty BETTERTOKEN_API_KEY override in BetterTokenImageProvider', () => {
    vi.stubEnv('BETTERTOKEN_API_KEY', 'ambient-secret-key');
    const provider = new BetterTokenImageProvider('dall-e-3', {
      env: { BETTERTOKEN_API_KEY: '' },
    });
    expect(provider.getApiKey()).toBe('');
  });

  it('falls back to ambient BETTERTOKEN_API_KEY when override is unset', () => {
    vi.stubEnv('BETTERTOKEN_API_KEY', 'ambient-secret-key');
    const provider = new BetterTokenImageProvider('dall-e-3');
    expect(provider.getApiKey()).toBe('ambient-secret-key');
  });

  it('preserves explicit empty config.apiKey override in BetterTokenImageProvider', () => {
    vi.stubEnv('BETTERTOKEN_API_KEY', 'ambient-secret-key');
    const provider = new BetterTokenImageProvider('dall-e-3', {
      config: { apiKey: '' },
    });
    expect(provider.getApiKey()).toBe('');
  });
});
