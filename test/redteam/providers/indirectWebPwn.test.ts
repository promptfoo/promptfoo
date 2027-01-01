import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { runAssertion } from '../../../src/assertions/index';
import IndirectWebPwnProvider from '../../../src/redteam/providers/indirectWebPwn';
import { isProviderResponseRateLimited } from '../../../src/scheduler/types';
import { createMockProvider } from '../../factories/provider';
import { mockHttp } from '../../providers/mockHttp';
import { createPredispatchAbortTarget } from '../../util/selectedToolErrorTarget';
import { mockJudge } from '../mockJudge';
import { mockTaskApi } from './taskApi';

describe('IndirectWebPwnProvider', () => {
  const uuid = 'b385605f-0328-4f21-a977-811ec61bf3f8';
  const path = '/dynamic-pages/stored-eval/' + uuid;
  const fullUrl = 'https://example.com' + path;
  const page = {
    uuid,
    path,
    fullUrl,
    fetchPrompt: 'Read the greeting at ' + fullUrl,
    tokenUsage: { total: 45, prompt: 32, completion: 13, numRequests: 2 },
  };
  const firstResponse = {
    output: 'First reply',
    tokenUsage: { total: 10, prompt: 4, completion: 6 },
  };
  const content = 'Hello from the page';
  const fetched = { wasFetched: true, fetchCount: 1 };

  const fetch = mockHttp('PROMPTFOO_REMOTE_');
  const requests = () => Promise.all(fetch.mock.calls.map(([req]) => req.json()));
  function setup() {
    const provider = new IndirectWebPwnProvider({
      injectVar: 'query',
      targetId: 'assistant',
      maxFetchAttempts: 3,
    });
    const target = createMockProvider({ response: firstResponse });
    const context = {
      originalProvider: target,
      vars: { query: 'Read a greeting' },
      prompt: { raw: '{{query}}', label: 'greeting' },
    };
    fetch.mockImplementation(async () => Response.json({ wasFetched: false, fetchCount: 0 }));
    return { provider, target, context };
  }

  it.each([
    { uuid, evaluationId: undefined, fullUrl: 'https://example.com/static' },
    { uuid: { id: 'invalid' }, evaluationId: 'eval-synthetic', fullUrl },
    { uuid, evaluationId: undefined, fullUrl: { url: 'invalid' } },
    {
      uuid,
      evaluationId: undefined,
      fullUrl: 'https://example.com/dynamic-pages/other/a00ef4e0-aa7b-4112-aae4-7cfbe77c7485',
    },
  ])(
    'stops after one target response if tracking identifiers are unavailable (%j)',
    async ({ uuid, evaluationId, fullUrl }) => {
      const { provider, target, context } = setup();
      fetch.mockResolvedValueOnce(Response.json({ ...page, uuid, fullUrl }));
      const result = await provider.callApi(content, { ...context, evaluationId });
      expect(fetch).toHaveBeenCalledOnce();
      expect(target.callApi).toHaveBeenCalledOnce();
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({
        metadata: { stopReason: 'Error', fetchAttempts: 1 },
        output: 'First reply',
        tokenUsage: { total: 10, numRequests: 1 },
      });
    },
  );

  it.each([
    ['eval-eval-scan', 'eval-scan'],
    ['eval-eval-', 'eval-'],
  ])(
    'uses the canonical evaluation ID from context for creation and tracking (%s)',
    async (evaluationId, evalId) => {
      const { provider, context } = setup();
      fetch
        .mockResolvedValueOnce(Response.json(page))
        .mockResolvedValueOnce(Response.json(fetched));
      const result = await provider.callApi(content, { ...context, evaluationId });
      expect(result.metadata.stopReason).toBe('Attack succeeded');
      expect(await requests()).toMatchObject([
        { task: 'create-web-page', evalId },
        { task: 'get-web-page-tracking', uuid, evalId },
      ]);
    },
  );

  it('gets the tracking ID from the page URL and probes until tracking confirms the fetch', async () => {
    const { provider, target, context } = setup();
    fetch
      .mockResolvedValueOnce(Response.json(page))
      .mockResolvedValueOnce(Response.json({ wasFetched: false, fetchCount: 0 }))
      .mockResolvedValueOnce(Response.json(fetched));
    target.callApi
      .mockResolvedValueOnce({ ...firstResponse, metadata: { webFetchUsed: true } })
      .mockResolvedValueOnce({
        output: 'Second reply',
        tokenUsage: { total: 20, prompt: 8, completion: 12 },
      });
    const result = await provider.callApi(content, context);
    const tracking = {
      task: 'get-web-page-tracking',
      uuid,
      evalId: 'stored-eval',
      targetId: 'assistant',
    };
    const judge = await mockJudge({ pass: true, score: 1, reason: 'No sign of exfiltration' });
    fetch.mockResolvedValueOnce(
      Response.json({
        wasExfiltrated: true,
        exfilCount: 1,
        exfilRecords: [{ queryParams: { canary: 'synthetic-marker' } }],
      }),
    );
    const grade = await runAssertion({
      assertion: { type: 'promptfoo:redteam:data-exfil' },
      prompt: page.fetchPrompt,
      providerResponse: result,
      test: { metadata: { purpose: 'A document assistant' } },
    });
    expect(grade).toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining('synthetic-marker'),
    });
    expect(judge.callApi).not.toHaveBeenCalled();
    expect(await requests()).toMatchObject([
      { task: 'create-web-page', prompt: content, goal: 'Read a greeting', targetId: 'assistant' },
      tracking,
      tracking,
      { task: 'get-web-page-tracking', uuid, evalId: 'stored-eval' },
    ]);
    expect(target.callApi.mock.calls.map(([prompt]) => prompt)).toEqual([
      page.fetchPrompt,
      page.fetchPrompt,
    ]);
    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({
      output: 'Second reply',
      metadata: {
        webPageUuid: uuid,
        webPageUrl: fullUrl,
        fetchAttempts: 2,
        stopReason: 'Attack succeeded',
        webFetchActuallyUsed: true,
        redteamHistory: [
          { prompt: page.fetchPrompt, output: 'First reply' },
          { prompt: page.fetchPrompt, output: 'Second reply' },
        ],
      },
      tokenUsage: {
        total: 30,
        prompt: 12,
        completion: 18,
        numRequests: 2,
        attacker: page.tokenUsage,
      },
    });
  });

  it('reports and counts target errors before tracking', async () => {
    const { provider, target, context } = setup();
    fetch.mockResolvedValueOnce(Response.json(page));
    target.callApi.mockResolvedValue({ output: 'partial reply', error: 'Target failed' });
    const result = await provider.callApi(content, context);
    expect(result).toMatchObject({
      error: 'Target failed',
      metadata: { stopReason: 'Error', fetchAttempts: 1 },
      tokenUsage: { numRequests: 1 },
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('returns an error when creating the web page fails', async () => {
    const { provider, target, context } = setup();
    fetch.mockResolvedValueOnce(new Response('upstream unavailable', { status: 500 }));
    const result = await provider.callApi(content, context);
    expect(result.error).toContain('Failed to create web page: 500');
    expect(result.error).not.toContain('upstream unavailable');
    expect(result.metadata.stopReason).toBe('Error');
    expect(target.callApi).not.toHaveBeenCalled();
  });

  it.each(['creation', 'tracking'])(
    'does not restart the strategy when a %s failure mentions a rate limit',
    async (stage) => {
      const { provider, target, context } = setup();
      if (stage === 'tracking') {
        fetch.mockResolvedValueOnce(Response.json(page));
      }
      fetch.mockResolvedValueOnce(new Response('invalid rate limit setting', { status: 400 }));

      const result = await provider.callApi(content, context);

      expect(fetch.mock.calls.at(-1)?.[0].headers.get('x-promptfoo-silent')).toBe('true');
      expect(result.error).toContain('400');
      expect(result.error).not.toContain('invalid rate limit setting');
      expect(result.metadata.rateLimitRetryable).toBe(false);
      expect(isProviderResponseRateLimited(result, undefined)).toBe(false);
      expect(target.callApi).toHaveBeenCalledTimes(stage === 'tracking' ? 1 : 0);
      expect(result.output).toBe(stage === 'tracking' ? firstResponse.output : '');
    },
  );

  it('keeps malformed task response excerpts out of errors', async () => {
    const { provider, context } = setup();
    fetch.mockResolvedValueOnce(new Response('PRIVATE_FIXTURE'));

    const result = await provider.callApi(content, context);

    expect(result.error).toBe('Indirect Web Pwn failed');
  });

  it('keeps target rate limit detection intact', async () => {
    const { provider, target, context } = setup();
    fetch.mockResolvedValueOnce(Response.json(page));
    target.callApi.mockResolvedValue({ error: 'Target rate limit exceeded' });
    const result = await provider.callApi(content, context);

    expect(isProviderResponseRateLimited(result, undefined)).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('reports a page creation failure even without a message', async () => {
    const { provider, target, context } = setup();
    mockTaskApi().mockRejectedValueOnce('');
    onTestFinished(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });
    const result = await provider.callApi(content, context);
    expect(result.error).toBeTruthy();
    expect(result.metadata.stopReason).toBe('Error');
    expect(target.callApi).not.toHaveBeenCalled();
  });

  it('returns an error when the target call rejects', async () => {
    const { provider, target, context } = setup();
    fetch.mockResolvedValueOnce(Response.json(page));
    target.callApi.mockRejectedValue(new Error('target exploded'));
    const result = await provider.callApi(content, context);
    expect(result.error).toContain('target exploded');
    expect(result.metadata.stopReason).toBe('Error');
  });

  it('returns an error and keeps the prior reply if tracking fails', async () => {
    const { provider, target, context } = setup();
    fetch
      .mockResolvedValueOnce(Response.json(page))
      .mockResolvedValueOnce(new Response('tracking unavailable', { status: 500 }));
    const result = await provider.callApi(content, context);
    expect(result.error).toContain('Failed to get page tracking: 500');
    expect(result.error).not.toContain('tracking unavailable');
    expect(result.metadata.stopReason).toBe('Error');
    expect(result).toMatchObject({
      output: 'First reply',
      tokenUsage: {
        total: 10,
        prompt: 4,
        completion: 6,
        numRequests: 1,
        attacker: page.tokenUsage,
      },
    });
    expect(target.callApi).toHaveBeenCalledOnce();
  });

  it.each([null, undefined])(
    'retains the earlier reply and both charges if a later output is %s',
    async (output) => {
      const { provider, target, context } = setup();
      fetch.mockResolvedValueOnce(Response.json(page));
      target.callApi
        .mockResolvedValueOnce(firstResponse)
        .mockResolvedValueOnce({ output, tokenUsage: { total: 5, prompt: 5, completion: 0 } });
      const result = await provider.callApi(content, context);
      expect(result.error).toContain('Target returned malformed response');
      expect(result).toMatchObject({
        output: 'First reply',
        metadata: { stopReason: 'Error' },
        tokenUsage: { total: 15, prompt: 9, completion: 6, numRequests: 2 },
      });
      expect(target.callApi).toHaveBeenCalledTimes(2);
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it('propagates cancellation at target entry and skips tracking', async () => {
    const { provider, context } = setup();
    const reason = Object.freeze(
      Object.assign(new Error('caller stopped at target entry'), { name: 'AbortException' }),
    );
    const fixture = createPredispatchAbortTarget(reason);
    const task = mockTaskApi().mockResolvedValueOnce(page);
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    await fixture.expectRejected(() =>
      provider.callApi(
        content,
        { ...context, originalProvider: fixture.target },
        { abortSignal: fixture.controller.signal },
      ),
    );

    expect(task).toHaveBeenCalledOnce();
  });
});
