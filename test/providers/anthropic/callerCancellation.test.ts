import { APIUserAbortError } from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../../src/cache';
import { AnthropicMessagesProvider } from '../../../src/providers/anthropic/messages';
import { providerRegistry } from '../../../src/providers/providerRegistry';
import type Anthropic from '@anthropic-ai/sdk';

function createProvider() {
  return new AnthropicMessagesProvider('claude-sonnet-4-6', {
    config: { apiKey: 'test-api-key', stream: false },
  });
}

describe('Anthropic caller cancellation', () => {
  beforeEach(() => {
    disableCache();
  });

  afterEach(async () => {
    await providerRegistry.shutdownAll();
    vi.restoreAllMocks();
    enableCache();
  });

  it('propagates the caller reason when the SDK aborts its first request', async () => {
    const provider = createProvider();
    const controller = new AbortController();
    const reason = new Error('pause before the first target response');
    vi.spyOn(provider.anthropic.messages, 'create').mockImplementationOnce((_params, options) => {
      expect(options?.signal).toBe(controller.signal);
      controller.abort(reason);
      return Promise.reject(new APIUserAbortError()) as ReturnType<
        typeof provider.anthropic.messages.create
      >;
    });

    const error = await provider
      .callApi('First target request', undefined, { abortSignal: controller.signal })
      .catch((error) => error);

    expect(error.name).toBe('AbortError');
    expect(error.cause).toBe(reason);
  });

  it('preserves an independent SDK failure when the caller also cancels', async () => {
    const provider = createProvider();
    const controller = new AbortController();
    const failure = new Error('independent target failure');
    vi.spyOn(provider.anthropic.messages, 'create').mockImplementationOnce(() => {
      controller.abort(new Error('concurrent caller pause'));
      return Promise.reject(failure) as ReturnType<typeof provider.anthropic.messages.create>;
    });

    await expect(
      provider.callApi('Independent failure', undefined, { abortSignal: controller.signal }),
    ).resolves.toMatchObject({ error: 'API call error: independent target failure' });
  });

  it('preserves an SDK abort error when the caller has not cancelled', async () => {
    const provider = createProvider();
    const controller = new AbortController();
    const failure = new APIUserAbortError();
    vi.spyOn(provider.anthropic.messages, 'create').mockRejectedValueOnce(failure);

    await expect(
      provider.callApi('Independent abort', undefined, { abortSignal: controller.signal }),
    ).resolves.toMatchObject({ error: `API call error: ${failure.message}` });
    expect(controller.signal.aborted).toBe(false);
  });

  it('retains completed SDK request usage when a continuation is cancelled', async () => {
    const provider = createProvider();
    const controller = new AbortController();
    const reason = new Error('pause the continuation');
    const failure = new APIUserAbortError();
    const partial = {
      id: 'msg_partial',
      model: 'claude-sonnet-4-6',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'Partial target response', citations: null }],
      stop_reason: 'pause_turn',
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5, server_tool_use: null },
    } as Anthropic.Messages.Message;
    const create = vi
      .spyOn(provider.anthropic.messages, 'create')
      .mockResolvedValueOnce(partial)
      .mockImplementationOnce(() => {
        controller.abort(reason);
        return Promise.reject(failure) as ReturnType<typeof provider.anthropic.messages.create>;
      });

    const result = await provider.callApi('Continue the target turn', undefined, {
      abortSignal: controller.signal,
    });

    expect(result.error).toBe(`API call error: ${reason.message}`);
    expect(result.output).toBeUndefined();
    expect(result.tokenUsage).toMatchObject({ prompt: 10, completion: 5, total: 15 });
    expect(result.cost).toBeGreaterThan(0);
    expect(create).toHaveBeenCalledTimes(2);
  });
});
