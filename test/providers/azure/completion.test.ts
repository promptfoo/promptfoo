import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AzureCompletionProvider } from '../../../src/providers/azure/completion';
import { mockHttp } from '../mockHttp';
import { withCompletedCache } from '../openai/shared';

const http = mockHttp('AZURE_');
aroundEach(withCompletedCache);
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const config = { apiHost: 'models.example', apiKey: 'key' };
const provider = () => new AzureCompletionProvider('writer', { config });
const usage = { total_tokens: 7, prompt_tokens: 4, completion_tokens: 3 };
beforeEach(() => {
  vi.stubEnv('OPENAI_STOP', undefined);
});

describe('Azure completions', () => {
  it('sends generation options and bills upstream prompt-cache reads separately from local replay', async () => {
    vi.stubEnv('OPENAI_STOP', '["END"]');
    http.mockResolvedValueOnce(
      Response.json({
        choices: [{ text: 'hello', finish_reason: 'length' }],
        usage: {
          total_tokens: 3000,
          prompt_tokens: 2000,
          completion_tokens: 1000,
          prompt_tokens_details: { cached_tokens: 500 },
        },
      }),
    );
    const p = new AzureCompletionProvider('gpt-5.6', {
      config: {
        ...config,
        apiVersion: 'preview',
        headers: { 'x-tenant': 'qa' },
        max_tokens: 23,
        temperature: 0.25,
        passthrough: { logprobs: 3, service_tier: 'priority' },
      },
    });
    const fresh = await p.callApi('greet');
    expect(fresh).toMatchObject({ output: 'hello', finishReason: 'length' });
    expect(fresh.tokenUsage).toEqual({ total: 3000, prompt: 2000, cached: 500, completion: 1000 });
    expect(fresh.cost).toBeCloseTo(0.0755, 12);
    const replay = await p.callApi('greet');
    expect(replay.output).toBe('hello');
    expect(replay.tokenUsage).toEqual({ total: 3000, cached: 3000 });
    expect(http).toHaveBeenCalledOnce();
    const [req] = http.mock.calls[0];
    expect(req.url).toBe(
      'https://models.example/openai/deployments/gpt-5.6/completions?api-version=preview',
    );
    expect(req.method).toBe('POST');
    expect(Object.fromEntries(req.headers)).toMatchObject({
      'content-type': 'application/json',
      'api-key': 'key',
      'x-tenant': 'qa',
    });
    expect(await req.json()).toMatchObject({
      model: 'gpt-5.6',
      prompt: 'greet',
      max_tokens: 23,
      temperature: 0.25,
      stop: ['END'],
      logprobs: 3,
      service_tier: 'priority',
    });
  });

  it.each([
    { name: 'empty choices', response: { choices: [] }, expected: undefined },
    { name: 'missing choices', response: {}, expected: undefined },
    { name: 'null first choice', response: { choices: [null] }, expected: undefined },
    {
      name: 'blank text',
      response: { choices: [{ text: '', finish_reason: 'stop' }] },
      expected: '',
    },
    {
      name: 'null text',
      response: { choices: [{ text: null, finish_reason: 'stop' }] },
      expected: '',
    },
    { name: 'missing text', response: { choices: [{}] }, expected: '' },
  ])('preserves output and usage for $name', async ({ response, expected }) => {
    http.mockResolvedValueOnce(Response.json({ ...response, usage }));
    const result = await provider().callApi('greet');
    expect(result.error).toBeUndefined();
    expect(result.output).toBe(expected);
    expect(result.tokenUsage).toEqual({ total: 7, prompt: 4, completion: 3 });
  });

  it('distinguishes a filtered completion from an empty one', async () => {
    http.mockResolvedValueOnce(
      Response.json({ choices: [{ text: null, finish_reason: 'content_filter' }], usage }),
    );
    expect(await provider().callApi('greet')).toMatchObject({
      output: expect.stringContaining('generated content was filtered'),
      finishReason: 'content_filter',
      guardrails: { flagged: true, flaggedInput: false, flaggedOutput: true },
    });
  });

  it('sends explicit auth headers over generated credentials and reports an input block', async () => {
    http.mockResolvedValueOnce(
      Response.json(
        { error: { code: 'content_filter', message: 'prompt blocked', status: 400 } },
        { status: 400 },
      ),
    );
    const p = new AzureCompletionProvider('writer', {
      config: { ...config, headers: { 'api-key': 'override' } },
    });
    expect(await p.callApi('greet')).toMatchObject({
      output: 'prompt blocked',
      guardrails: { flagged: true, flaggedInput: true, flaggedOutput: false },
    });
    expect(http.mock.calls[0][0].headers.get('api-key')).toBe('override');
  });

  it('surfaces a gateway diagnostic', async () => {
    http.mockResolvedValueOnce(new Response('gateway refused', { status: 400 }));
    expect((await provider().callApi('greet')).error).toContain('gateway refused');
  });

  it('returns an error for a malformed success with no usage', async () => {
    http.mockResolvedValueOnce(Response.json({}));
    expect(await provider().callApi('greet')).toMatchObject({
      error: expect.stringContaining('API response error'),
    });
  });

  it('requires a host before dispatch', async () => {
    const p = new AzureCompletionProvider('writer', { config: { apiKey: 'key' } });
    await expect(p.callApi('greet')).rejects.toThrow('Azure API host must be set');
    expect(http).not.toHaveBeenCalled();
  });

  it('rejects invalid stop sequences before dispatch', async () => {
    vi.stubEnv('OPENAI_STOP', '{invalid');
    await expect(provider().callApi('greet')).rejects.toThrow(
      'OPENAI_STOP is not a valid JSON string',
    );
    expect(http).not.toHaveBeenCalled();
  });

  it('preserves a completed input block on late abort', async () => {
    const controller = new AbortController();
    http.mockImplementationOnce(async () => {
      controller.abort(new Error('stop completion'));
      return Response.json(
        { error: { code: 'content_filter', message: 'prompt blocked', status: 400 } },
        { status: 400 },
      );
    });
    await expect(
      provider().callApi('greet', undefined, { abortSignal: controller.signal }),
    ).resolves.toMatchObject({
      output: 'prompt blocked',
      guardrails: { flagged: true, flaggedInput: true, flaggedOutput: false },
    });
    expect(http).toHaveBeenCalledOnce();
  });

  it.each(['before', 'during', 'late'])('cancels a completion %s transport', async (stage) => {
    const controller = new AbortController();
    const stop = () => controller.abort(new Error('stop completion'));
    http.mockImplementationOnce(async (request) => {
      stop();
      expect(request.signal.aborted).toBe(true);
      if (stage === 'during') {
        throw controller.signal.reason;
      }
      return Response.json({ choices: [{ text: 'hello' }], usage });
    });
    if (stage === 'before') {
      stop();
    }
    await expect(
      provider().callApi('greet', undefined, { abortSignal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError', message: 'stop completion' });
    expect(http).toHaveBeenCalledTimes(stage === 'before' ? 0 : 1);
  });

  it('cancels a completion while authentication is pending', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const p = provider();
    vi.spyOn(p, 'ensureInitialized').mockReturnValue(new Promise<void>(() => {}));
    const call = p.callApi('greet', undefined, { abortSignal: controller.signal });
    const outcome = call.then(
      () => 'resolved',
      (error: Error) => error,
    );
    controller.abort(new Error('stop completion'));
    await vi.advanceTimersByTimeAsync(0);
    expect(await Promise.race([outcome, Promise.resolve('still pending')])).toMatchObject({
      name: 'AbortError',
      message: 'stop completion',
    });
    expect(http).not.toHaveBeenCalled();
  });
});
