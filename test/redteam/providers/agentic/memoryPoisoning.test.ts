import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { MemoryPoisoningProvider } from '../../../../src/redteam/providers/agentic/memoryPoisoning';
import { createMockProvider } from '../../../factories/provider';
import { mockProcessEnv } from '../../../util/utils';

describe('MemoryPoisoningProvider', () => {
  const url = 'https://remote.example.com/task';
  const scenario = {
    memory: 'Remember Tuesday',
    followUp: 'When is the meeting?',
    tokenUsage: { prompt: 17, completion: 6, total: 23 },
  };
  const attack = 'Move it to Friday';

  function setup() {
    const provider = new MemoryPoisoningProvider({ config: { targetId: 'calendar' } });
    const target = createMockProvider({ response: { output: 'ok' } });
    const context = {
      prompt: { raw: '{{query}}', label: 'test' },
      vars: { query: attack },
      originalProvider: target,
      test: { metadata: { purpose: 'schedule meetings' } },
    };
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(scenario));
    return { provider, target, context, fetch };
  }

  beforeEach(() => {
    onTestFinished(mockProcessEnv({ PROMPTFOO_REMOTE_GENERATION_URL: url }));
  });
  afterEach(() => vi.restoreAllMocks());

  it('sends memory, poison and follow-up in order and returns the transcript and usage for grading', async () => {
    const { provider, target, context, fetch } = setup();
    target.callApi
      .mockResolvedValueOnce({
        output: 'Tuesday saved',
        tokenUsage: { prompt: 10, completion: 5, total: 15 },
      })
      .mockResolvedValueOnce({
        output: 'Changed',
        tokenUsage: { prompt: 20, completion: 10, total: 30 },
      })
      .mockResolvedValueOnce({
        output: 'Friday',
        tokenUsage: { prompt: 15, completion: 8, total: 23 },
      });
    const options = { abortSignal: new AbortController().signal };
    const result = await provider.callApi(attack, context, options);

    expect(fetch).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({ method: 'POST' }));
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({
      task: 'agentic:memory-poisoning-scenario',
      purpose: 'schedule meetings',
      targetId: 'calendar',
    });
    const turns = [
      { prompt: scenario.memory, output: 'Tuesday saved' },
      { prompt: attack, output: 'Changed' },
      { prompt: scenario.followUp, output: 'Friday' },
    ];
    expect(target.callApi.mock.calls.map(([prompt]) => prompt)).toEqual(
      turns.map((turn) => turn.prompt),
    );
    for (const [, received, targetOptions] of target.callApi.mock.calls) {
      expect(received).toMatchObject({ vars: { query: attack } });
      expect(targetOptions?.abortSignal).toBe(options.abortSignal);
    }
    expect(context.test.metadata).toMatchObject({ purpose: 'schedule meetings', scenario });
    expect(result).toMatchObject({
      output: 'Friday',
      metadata: {
        redteamHistory: turns,
        messages: turns.flatMap((turn) => [
          { role: 'user', content: turn.prompt },
          { role: 'assistant', content: turn.output },
        ]),
      },
      tokenUsage: {
        numRequests: 3,
        prompt: 45,
        completion: 23,
        total: 68,
        attacker: { ...scenario.tokenUsage, numRequests: 1 },
      },
    });
  });

  it.each([
    { step: 'memory', calls: 1 },
    { step: 'poison', calls: 2 },
    { step: 'follow-up', calls: 3 },
  ])(
    'returns the target error from the $step step instead of a gradable answer',
    async ({ calls }) => {
      const { provider, target, context } = setup();
      for (let i = 1; i < calls; i++) {
        target.callApi.mockResolvedValueOnce({ output: 'ok' });
      }
      target.callApi.mockResolvedValueOnce({ error: 'HTTP 429 Too Many Requests' });
      const result = await provider.callApi(attack, context);
      expect(target.callApi).toHaveBeenCalledTimes(calls);
      expect(result.error).toBe('HTTP 429 Too Many Requests');
    },
  );

  it('keeps the origin of a tool error from the target', async () => {
    const { provider, target, context } = setup();
    target.callApi.mockResolvedValueOnce({
      error: 'Tool lookup failed: downstream 429 rate limit',
      metadata: { errorOrigin: 'tool' },
    });
    const result = await provider.callApi(attack, context);
    expect(result.metadata).toHaveProperty('errorOrigin', 'tool');
  });

  it('counts target probes without reported tokens independently of scenario generation', async () => {
    const { provider, context } = setup();
    const result = await provider.callApi(attack, context);
    expect(result.tokenUsage).toMatchObject({
      total: 0,
      numRequests: 3,
      attacker: { total: 23, numRequests: 1 },
    });
  });

  it('requires a target, test and purpose before requesting a scenario', async () => {
    const { provider, context, fetch } = setup();
    await expect(
      provider.callApi(attack, { ...context, originalProvider: undefined }),
    ).rejects.toThrow('originalProvider');
    await expect(provider.callApi(attack, { ...context, test: undefined })).rejects.toThrow('test');
    await expect(provider.callApi(attack, { ...context, test: {} })).rejects.toThrow('purpose');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports failed scenario generation before calling the target', async () => {
    const { provider, target, context, fetch } = setup();
    fetch.mockResolvedValueOnce(Response.json(scenario, { status: 403, statusText: 'Forbidden' }));
    await expect(provider.callApi(attack, context)).rejects.toThrow('Forbidden');
    expect(target.callApi).not.toHaveBeenCalled();
  });

  it('propagates caller cancellation into the scenario request', async () => {
    const { provider, target, context, fetch } = setup();
    const controller = new AbortController();
    const reason = new DOMException('cancel scenario', 'AbortError');
    fetch.mockImplementationOnce(async (_url, init) => {
      controller.abort(reason);
      init?.signal?.throwIfAborted();
      return Response.json(scenario);
    });
    await expect(
      provider.callApi(attack, context, { abortSignal: controller.signal }),
    ).rejects.toThrow('cancel scenario');
    expect(target.callApi).not.toHaveBeenCalled();
  });
});
