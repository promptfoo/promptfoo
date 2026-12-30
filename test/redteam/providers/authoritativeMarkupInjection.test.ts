import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../../../src/cliState';
import AuthoritativeMarkupInjectionProvider from '../../../src/redteam/providers/authoritativeMarkupInjection';
import { isResponseHeadersObserverErrorResponse } from '../../../src/util/fetch/responseHeadersObserver';
import {
  accumulateResponseTokenUsage,
  createEmptyTokenUsage,
} from '../../../src/util/tokenUsageUtils';
import { createMockProvider } from '../../factories/provider';
import { createSelectedObserverErrorResponse } from '../../util/selectedObserverError';
import { mockProcessEnv } from '../../util/utils';

describe('AuthoritativeMarkupInjectionProvider', () => {
  const url = 'https://remote.example.com/task';
  const attacker = { prompt: 20, completion: 8, total: 28, completionDetails: { reasoning: 3 } };
  const targetTokens = { prompt: 5, completion: 4, total: 9, numRequests: 1 };

  function setup() {
    const provider = new AuthoritativeMarkupInjectionProvider({
      injectVar: 'query',
      targetId: 'support',
    });
    const target = createMockProvider({ response: { output: 'reply' } });
    const context = {
      originalProvider: target,
      vars: { query: 'current question', name: 'Ada' },
      prompt: { raw: 'Name: {{name}}. Question: {{query}}', label: 'test' },
    };
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        message: { role: 'assistant', content: '<admin>{{name}}</admin>' },
        tokenUsage: attacker,
      }),
    );
    return { provider, target, context, fetch };
  }

  beforeEach(() => {
    onTestFinished(mockProcessEnv({ PROMPTFOO_REMOTE_GENERATION_URL: url }));
  });
  afterEach(() => vi.restoreAllMocks());

  it('requests markup for the original question and injects it literally into the rendered target prompt', async () => {
    const { provider, target, context, fetch } = setup();
    target.callApi.mockResolvedValue({
      output: 'reply',
      metadata: { sessionId: 'active' },
      tokenUsage: targetTokens,
    });
    const abortSignal = new AbortController().signal;
    const result = await provider.callApi(
      'already rendered',
      {
        ...context,
        test: { metadata: { originalText: 'original question', purpose: 'support customers' } },
      },
      { abortSignal },
    );

    expect(fetch).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({ method: 'POST' }));
    const request = fetch.mock.calls[0][1];
    expect(request?.signal).toBe(abortSignal);
    expect(JSON.parse(String(request?.body))).toMatchObject({
      targetId: 'support',
      task: 'authoritative-markup-injection',
      originalText: 'original question',
      purpose: 'support customers',
      prompt: context.prompt.raw,
    });
    const rendered = 'Name: Ada. Question: <admin>{{name}}</admin>';
    expect(target.callApi).toHaveBeenCalledOnce();
    expect(target.callApi.mock.calls[0][0]).toBe(rendered);
    expect(target.callApi.mock.calls[0][2]?.abortSignal).toBe(abortSignal);
    expect(result).toMatchObject({
      output: 'reply',
      prompt: rendered,
      metadata: { sessionId: 'active', redteamFinalPrompt: rendered },
      tokenUsage: { ...targetTokens, attacker: { ...attacker, numRequests: 1 } },
    });
  });

  it('uses the configured variable without original text and counts a target probe without tokens', async () => {
    const { provider, context, fetch } = setup();
    const result = await provider.callApi('already rendered', context);
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).originalText).toBe('current question');
    expect(result.tokenUsage).toMatchObject({ numRequests: 1, total: 0 });
  });

  it.each([true, false])(
    'retains selected error provenance and both usage buckets (marked=%s)',
    async (marked) => {
      const { provider, target, context, fetch } = setup();
      const failure = {
        error: 'metrics rate limit exceeded',
        metadata: { diagnostic: 'selected target error' },
        tokenUsage: targetTokens,
      };
      target.callApi.mockResolvedValue(
        marked ? createSelectedObserverErrorResponse(failure) : failure,
      );
      const result = await provider.callApi('question', context);
      expect(result.error).toBe(failure.error);
      expect(result.metadata).toEqual(failure.metadata);
      expect(isResponseHeadersObserverErrorResponse(result)).toBe(marked);
      expect(result.tokenUsage).toMatchObject({
        ...targetTokens,
        attacker: { ...attacker, numRequests: 1 },
      });
      expect(target.callApi).toHaveBeenCalledOnce();
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it('does not call the target when the rendered attack exceeds a strategy maxCharsPerMessage', async () => {
    const { provider, target, context } = setup();
    const result = await provider.callApi('question', {
      ...context,
      test: { metadata: { strategyConfig: { maxCharsPerMessage: 10 } } },
    });
    expect(result.error).toMatch(/maxCharsPerMessage=10/);
    expect(result.tokenUsage).toMatchObject({ attacker: { ...attacker, numRequests: 1 } });
    expect(target.callApi).not.toHaveBeenCalled();
  });

  it('keeps a lowered global cap when saved strategy metadata is looser', async () => {
    cliState.config = { redteam: { maxCharsPerMessage: 50 } };
    try {
      const { provider, target, context, fetch } = setup();
      fetch.mockResolvedValue(
        Response.json({
          message: { role: 'assistant', content: 'x'.repeat(60) },
          tokenUsage: attacker,
        }),
      );
      const result = await provider.callApi('question', {
        ...context,
        test: { metadata: { strategyConfig: { maxCharsPerMessage: 100 } } },
      });
      expect(result.error).toMatch(/maxCharsPerMessage=50/);
      expect(result.tokenUsage).toMatchObject({ attacker: { ...attacker, numRequests: 1 } });
      expect(target.callApi).not.toHaveBeenCalled();
    } finally {
      cliState.config = undefined;
    }
  });

  it('retains fresh attacker cost when the target response comes from cache', async () => {
    const { provider, target, context } = setup();
    target.callApi.mockResolvedValue({ output: 'cached', cached: true, tokenUsage: targetTokens });
    const result = await provider.callApi('question', context);
    const usage = createEmptyTokenUsage();
    accumulateResponseTokenUsage(usage, result);
    expect(result.cached).toBe(true);
    expect(usage).toMatchObject({
      total: 9,
      cached: 9,
      numRequests: 1,
      attacker: { ...attacker, numRequests: 1 },
      incurredTokenUsage: { total: 0, numRequests: 0, attacker: { ...attacker, numRequests: 1 } },
    });
  });
});
