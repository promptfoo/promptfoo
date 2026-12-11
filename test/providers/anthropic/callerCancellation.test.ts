import { APIUserAbortError } from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../../src/cache';
import { callGradingProvider as callMatcherGradingProvider } from '../../../src/matchers/providers';
import { AnthropicMessagesProvider } from '../../../src/providers/anthropic/messages';
import { providerRegistry } from '../../../src/providers/providerRegistry';
import { callGradingProvider } from '../../../src/redteam/providers/shared';
import {
  getProviderCallExecutionContext,
  withProviderCallExecutionContext,
  withTargetProviderCall,
} from '../../../src/scheduler/providerCallExecutionContext';
import type Anthropic from '@anthropic-ai/sdk';

import type { ProviderResponse } from '../../../src/types/index';

function createProvider() {
  return new AnthropicMessagesProvider('claude-sonnet-4-6', {
    config: { apiKey: 'test-api-key', stream: false },
  });
}

function paidMessage(
  text: string,
  prompt: number,
  completion: number,
  webSearchRequests = 0,
): Anthropic.Messages.Message {
  return {
    id: `msg_${text}`,
    model: 'claude-sonnet-4-6',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text, citations: null }],
    stop_reason: 'pause_turn',
    stop_sequence: null,
    usage: {
      input_tokens: prompt,
      output_tokens: completion,
      server_tool_use: { web_search_requests: webSearchRequests, web_fetch_requests: 0 },
    },
  } as Anthropic.Messages.Message;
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

  it('records all paid continuation fragments once before propagating caller cancellation', async () => {
    const provider = createProvider();
    const controller = new AbortController();
    const reason = new Error('pause after two paid fragments');
    const onTargetResponse = vi.fn<(prompt: string, response: ProviderResponse) => void>();
    const create = vi
      .spyOn(provider.anthropic.messages, 'create')
      .mockResolvedValueOnce(paidMessage('First paid fragment', 10, 5, 2))
      .mockResolvedValueOnce(paidMessage('Second paid fragment', 4, 2, 1))
      .mockImplementationOnce(() => {
        controller.abort(reason);
        return Promise.reject(new APIUserAbortError()) as ReturnType<
          typeof provider.anthropic.messages.create
        >;
      });

    await expect(
      withProviderCallExecutionContext({ onTargetResponse }, () =>
        withTargetProviderCall(provider, () =>
          provider.callApi('Continue the paid turn', undefined, { abortSignal: controller.signal }),
        ),
      ),
    ).rejects.toMatchObject({ name: 'AbortError', cause: reason });

    expect(onTargetResponse).toHaveBeenCalledOnce();
    const [prompt, partial] = onTargetResponse.mock.calls[0];
    expect(prompt).toBe('Continue the paid turn');
    expect(partial.output).toContain('First paid fragment');
    expect(partial.output).toContain('Second paid fragment');
    expect(partial.tokenUsage).toMatchObject({ prompt: 14, completion: 7, total: 21 });
    // Charge all three completed searches as well as both requests' tokens.
    expect(partial.cost).toBeCloseTo(0.03 + (14 * 3 + 7 * 15) / 1e6, 8);
    expect(partial.error).toBe(`API call error: ${reason.message}`);
    expect(create).toHaveBeenCalledTimes(3);
  });

  it.each([
    new Error('independent continuation failure'),
    new DOMException('independent continuation timeout', 'TimeoutError'),
  ])('keeps a concurrent continuation failure independent: $name', async (failure) => {
    const provider = createProvider();
    const controller = new AbortController();
    const onTargetResponse = vi.fn();
    vi.spyOn(provider.anthropic.messages, 'create')
      .mockResolvedValueOnce(paidMessage('Paid before failure', 10, 5))
      .mockImplementationOnce(() => {
        controller.abort(new Error('concurrent pause'));
        return Promise.reject(failure) as ReturnType<typeof provider.anthropic.messages.create>;
      });

    const response = await withProviderCallExecutionContext({ onTargetResponse }, () =>
      withTargetProviderCall(provider, () =>
        provider.callApi('Continue independently failing work', undefined, {
          abortSignal: controller.signal,
        }),
      ),
    );

    expect(response.error).toBe(`API call error: ${failure.message}`);
    expect(response.tokenUsage).toMatchObject({ prompt: 10, completion: 5, total: 15 });
    expect(response.cost).toBeGreaterThan(0);
    expect(onTargetResponse).not.toHaveBeenCalled();
  });

  it('keeps the partial-answer fallback when a continuation fails without caller cancellation', async () => {
    const provider = createProvider();
    const controller = new AbortController();
    const onTargetResponse = vi.fn();
    vi.spyOn(provider.anthropic.messages, 'create')
      .mockResolvedValueOnce(paidMessage('Retained partial answer', 10, 5))
      .mockRejectedValueOnce(new Error('continuation unavailable'));

    const response = await withProviderCallExecutionContext({ onTargetResponse }, () =>
      withTargetProviderCall(provider, () =>
        provider.callApi('Keep an available partial answer', undefined, {
          abortSignal: controller.signal,
        }),
      ),
    );

    expect(response.error).toBeUndefined();
    expect(response.output).toBe('Retained partial answer');
    expect(response.tokenUsage).toMatchObject({ prompt: 10, completion: 5, total: 15 });
    expect(response.cost).toBeGreaterThan(0);
    expect(onTargetResponse).not.toHaveBeenCalled();
  });

  it.each(['redteam', 'matcher'])(
    'clears a nested target receiver for a %s grader while preserving cancellation context',
    async (mode) => {
      const provider = createProvider();
      const controller = new AbortController();
      const reason = new Error('pause a nested grader');
      const onTargetResponse = vi.fn();
      const parentContext = {
        abortSignal: controller.signal,
        rateLimitProvider: provider,
        onTargetResponse,
        targetProvider: provider,
      };
      const create = vi
        .spyOn(provider.anthropic.messages, 'create')
        .mockResolvedValueOnce(paidMessage('Partial grading text', 100, 50))
        .mockImplementationOnce(() => {
          expect(getProviderCallExecutionContext()).toMatchObject({
            abortSignal: controller.signal,
            rateLimitProvider: provider,
            onTargetResponse,
          });
          expect(getProviderCallExecutionContext()?.targetProvider).toBeUndefined();
          controller.abort(reason);
          return Promise.reject(new APIUserAbortError()) as ReturnType<
            typeof provider.anthropic.messages.create
          >;
        });
      const options = { abortSignal: controller.signal };

      await withProviderCallExecutionContext(parentContext, async () => {
        const call =
          mode === 'redteam'
            ? callGradingProvider(provider, 'Grade the target', undefined, options)
            : callMatcherGradingProvider(provider, 'judge', () =>
                provider.callApi('Grade the target', undefined, options),
              );
        await expect(call).rejects.toMatchObject({ name: 'AbortError', cause: reason });
        expect(getProviderCallExecutionContext()).toBe(parentContext);
      });

      expect(onTargetResponse).not.toHaveBeenCalled();
      expect(create).toHaveBeenCalledTimes(2);
    },
  );
});
