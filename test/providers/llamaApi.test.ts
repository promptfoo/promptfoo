import { describe, expect, it } from 'vitest';
import { createLlamaApiProvider, LlamaApiProvider } from '../../src/providers/llamaApi';

describe('legacy Llama API configs', () => {
  it.each([
    ['llamaapi:chat:vendor:model:version', 'llamaapi:vendor:model:version'],
    ['llamaapi:chatty:model', 'llamaapi:chatty:model'],
    ['llamaapi:chat', 'llamaapi:'],
  ])('preserves the model in %s', (path, id) => {
    expect(createLlamaApiProvider(path).id()).toBe(id);
  });

  it('retains user options but enforces the Llama endpoint and outer credentials', () => {
    const passthrough = { custom_param: 'value' };
    const provider = createLlamaApiProvider('llamaapi:vendor:model', {
      config: {
        id: 'nested-id',
        env: { LLAMA_API_KEY: 'nested' },
        config: {
          temperature: 0.8,
          max_tokens: 2048,
          apiBaseUrl: 'https://gateway.example/v1',
          apiKeyEnvar: 'CUSTOM_API_KEY',
          passthrough,
        },
      },
      id: 'outer-id',
      env: { LLAMA_API_KEY: 'outer' },
    }) as LlamaApiProvider;

    passthrough.custom_param = 'changed';
    expect(provider.id()).toBe('outer-id');
    expect(provider.getApiKey()).toBe('outer');
    expect(provider.toJSON().config).toMatchObject({
      apiBaseUrl: 'https://api.llama.com/compat/v1',
      apiKeyEnvar: 'LLAMA_API_KEY',
      temperature: 0.8,
      max_tokens: 2048,
      passthrough: { custom_param: 'value' },
    });
  });

  it('serializes the model and defaults without exposing or erasing the API key', () => {
    const provider = new LlamaApiProvider('test-model', {
      config: { apiKey: 'secret', temperature: 0.5 },
    });
    expect(provider.toJSON()).toEqual({
      provider: 'llamaapi',
      model: 'test-model',
      config: {
        temperature: 0.5,
        apiBaseUrl: 'https://api.llama.com/compat/v1',
        apiKeyEnvar: 'LLAMA_API_KEY',
        passthrough: {},
      },
    });
    expect(provider.getApiKey()).toBe('secret');
  });
});
