import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCache } from '../../../src/cache';
import { createResponseMessage as text } from '../../factories/literalFixtures';
import { withCompletedCache } from '../openai/shared';
import { agent, createProvider, mockFoundry, reply, usage } from './foundry-agent-transport';

// gpt-4.1 charges $2 / $0.50 / $8 per million new input / cached input / output tokens.
const turnCost = 60e-6;
const tool = (callId = 'call_one', city = 'Paris') => ({
  type: 'function_call',
  call_id: callId,
  name: 'lookup',
  arguments: JSON.stringify({ city }),
});
const toolTurn = (fields: Record<string, unknown> = {}) => reply('first', [tool()], fields);
const answer = (fields: Record<string, unknown> = {}) => reply('last', [text('done')], fields);

describe('Foundry Responses conversation and accounting', () => {
  const { respond, respondWith, lookup } = mockFoundry();
  aroundEach(withCompletedCache);
  const callback = vi.fn();
  const provider = (config: Record<string, unknown> = {}) =>
    createProvider({ functionToolCallbacks: { lookup: callback }, ...config });

  beforeEach(() => {
    callback.mockReset().mockResolvedValue('sunny');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('preserves effective instructions, tools, schema, model and generation settings across three turns', async () => {
    respondWith(
      toolTurn(),
      reply('second', [tool('call_two')]),
      reply('last', [text('{"weather":"sunny"}')]),
    );
    const tools = [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }];
    const schema = {
      type: 'object',
      properties: { weather: { type: 'string' } },
      required: ['weather'],
      additionalProperties: false,
    };
    const result = await provider({
      instructions: 'provider instructions',
      temperature: 1,
      top_p: 0.9,
    }).callApi('weather?', {
      prompt: {
        config: {
          instructions: 'Return weather JSON',
          modelName: 'gpt-4.1',
          tools,
          response_format: {
            type: 'json_schema',
            json_schema: { name: 'weather', schema, strict: false },
          },
          max_output_tokens: 77,
          temperature: 0,
          reasoning_effort: 'low',
          verbosity: 'low',
          metadata: { task: 'weather' },
          passthrough: {
            previous_response_id: 'old',
            parallel_tool_calls: false,
            store: null,
            include: ['message.output_text.logprobs'],
          },
        },
      },
    } as any);
    const [first, second, last] = respond.mock.calls.map(([body]) => body);
    const { input: _input, ...settings } = first;
    expect(first.input).toEqual([{ type: 'message', role: 'user', content: 'weather?' }]);
    expect(settings).toMatchObject({
      agent_reference: { name: agent.name, type: 'agent_reference' },
      previous_response_id: 'old',
      metadata: { task: 'weather' },
      include: ['message.output_text.logprobs'],
      instructions: 'Return weather JSON',
      model: 'gpt-4.1',
      tools,
      temperature: 0,
      text: {
        format: { type: 'json_schema', name: 'weather', schema, strict: false },
        verbosity: 'low',
      },
      reasoning: { effort: 'low' },
      max_output_tokens: 77,
      top_p: 0.9,
      parallel_tool_calls: false,
      store: null,
    });
    expect(second).toEqual({
      ...settings,
      previous_response_id: 'first',
      input: [{ type: 'function_call_output', call_id: 'call_one', output: 'sunny' }],
    });
    expect(last).toEqual({
      ...settings,
      previous_response_id: 'second',
      input: [{ type: 'function_call_output', call_id: 'call_two', output: 'sunny' }],
    });
    expect(result.output).toEqual({ weather: 'sunny' });
    expect(callback).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['required', 'auto'],
    [{ type: 'function', name: 'lookup' }, 'auto'],
    [
      { type: 'allowed_tools', mode: 'required', tools: [{ type: 'function', name: 'lookup' }] },
      { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'function', name: 'lookup' }] },
    ],
    ['auto', 'auto'],
    ['none', 'none'],
  ])(
    'relaxes first-turn forcing while preserving tool restrictions: %j',
    async (choice, continuationChoice) => {
      respondWith(toolTurn(), answer());
      await provider({ tool_choice: choice }).callApi('weather?');
      expect(respond.mock.calls[0][0].tool_choice).toEqual(choice);
      expect(respond.mock.calls[1][0].tool_choice).toEqual(continuationChoice);
    },
  );

  it.each(['conv_one', { id: 'conv_one' }])(
    'uses the same conversation without response linkage: %j',
    async (conversation) => {
      respondWith(toolTurn(), answer());
      const result = await provider().callApi('weather?', {
        prompt: { config: { passthrough: { conversation, store: null } } },
      } as any);
      expect(result.output).toBe('done');
      expect(respond.mock.calls[0][0].store).toBeNull();
      expect(respond.mock.calls[1][0]).toEqual({
        agent_reference: { name: agent.name, type: 'agent_reference' },
        conversation,
        store: null,
        input: [{ type: 'function_call_output', call_id: 'call_one', output: 'sunny' }],
      });
    },
  );

  it.each([{ conversation: 'conv' }, { previous_response_id: 'old' }])(
    'does not cache stateful requests: %j',
    async (passthrough) => {
      const write = vi.spyOn(getCache(), 'set');
      respond.mockResolvedValue(answer());
      const p = provider({ passthrough, functionToolCallbacks: undefined });
      expect(await p.callApi('same')).toMatchObject({ output: 'done' });
      expect(await p.callApi('same')).toMatchObject({ output: 'done' });
      expect(respond).toHaveBeenCalledTimes(2);
      expect(write).not.toHaveBeenCalled();
    },
  );

  it.each([
    [{ conversation: 'conv', previous_response_id: 'old' }, 'cannot be used together'],
    [{ stream: true }, 'non-streaming'],
    [{ background: true }, 'foreground'],
    [{ store: false }, 'stateless tool history'],
    [{ store: 'false' }, 'must be a boolean'],
    [{ store: 0 }, 'must be a boolean'],
  ])('rejects unsupported request combinations before SDK work: %j', async (passthrough, error) => {
    const result = await provider().callApi('weather?', {
      prompt: { config: { passthrough } },
    } as any);
    expect(result.error).toContain(error);
    expect(lookup).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'preserves store: %s on single-turn requests without automatic callbacks',
    async (store) => {
      respond.mockResolvedValue(answer());
      const result = await provider({
        passthrough: { store },
        functionToolCallbacks: undefined,
      }).callApi('weather?');
      expect(result.output).toBe('done');
      expect(respond.mock.calls[0][0].store).toBe(store);
    },
  );

  it('submits id-less parallel calls with their call IDs in a single allowed batch', async () => {
    callback.mockImplementation((args: string) => JSON.parse(args).city);
    const humidity = vi.fn().mockResolvedValue('dry');
    respondWith(
      reply('first', [tool('one'), { ...tool('two'), name: 'humidity' }, tool('three', 'Oslo')]),
      answer(),
    );
    const result = await provider({
      maxToolIterations: 1,
      functionToolCallbacks: { lookup: callback, humidity },
    }).callApi('weather?');
    expect(result.output).toBe('done');
    expect(result.error).toBeUndefined();
    expect(callback).toHaveBeenCalledTimes(2);
    expect(humidity).toHaveBeenCalledOnce();
    expect(respond.mock.calls[1][0].input).toEqual([
      { type: 'function_call_output', call_id: 'one', output: 'Paris' },
      { type: 'function_call_output', call_id: 'two', output: 'dry' },
      { type: 'function_call_output', call_id: 'three', output: 'Oslo' },
    ]);
  });

  it.each([
    [tool('one'), { ...tool('two'), name: 'toString' }],
    [tool('one'), { ...tool('two'), arguments: null }],
    [tool('one'), tool('one')],
  ])('does not execute part of an unresolved/invalid batch: %j', async (...calls) => {
    respond.mockResolvedValue(reply('first', calls));
    const result = await provider().callApi('weather?');
    expect(result.output).toContain('"call_id":"one"');
    expect(callback).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledOnce();
  });

  // The bundled SDK reads item.type while deriving output_text for marked
  // responses. A null item reaches the provider in an unmarked payload.
  it.each([
    [42, 'response'],
    [null, undefined],
  ] as const)(
    'preserves usable output and accounting without executing a batch containing %s',
    async (item, object) => {
      const response = reply('first', [item, tool(), text('partial answer')], { object });
      respond.mockResolvedValue(response);

      const result = await provider().callApi('weather?');

      expect(result.error).toBeUndefined();
      expect(result.output).toContain('partial answer');
      expect(result.output).toContain('"call_id":"call_one"');
      expect(result.raw?.output).toEqual(response.output);
      expect(result.tokenUsage).toMatchObject({
        prompt: 10,
        completion: 5,
        total: 15,
        numRequests: 1,
      });
      expect(result.cost).toBeCloseTo(turnCost, 12);
      expect(callback).not.toHaveBeenCalled();
      expect(respond).toHaveBeenCalledOnce();
    },
  );

  it.each([
    {
      name: 'an outstanding tool call without an item ID',
      response: reply('late', [tool('call_two')]),
      error: expect.stringContaining('tool-calling loop timed out after 100ms'),
      output: undefined,
    },
    {
      name: 'a final answer with a null item',
      response: reply('last', [null, text('final answer')], { object: undefined }),
      error: undefined,
      output: 'final answer',
    },
  ])('handles $name after the tool-loop deadline', async ({ response, error, output }) => {
    vi.useFakeTimers();
    respond.mockResolvedValueOnce(toolTurn()).mockImplementationOnce(async () => {
      vi.advanceTimersByTime(101);
      return response;
    });
    const result = await provider({ maxPollTimeMs: 100 }).callApi('weather?');
    expect(result.error).toEqual(error);
    expect(result.output).toBe(output);
    expect(result.tokenUsage).toMatchObject({ total: 30, numRequests: 2 });
    expect(callback).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledTimes(2);
  });

  it.each(['failed', 'cancelled', 'incomplete', 'queued', 'in_progress'])(
    'preserves %s as an error even with partial text',
    async (status) => {
      const response = reply('first', [text('partial'), tool()], {
        status,
        incomplete_details: status === 'incomplete' ? { reason: 'max_output_tokens' } : null,
      });
      respond.mockResolvedValue(response);
      const result = await provider().callApi('weather?');
      expect(result.error).toContain(status);
      expect(result.output).toContain('partial');
      expect(result.raw).toMatchObject(response);
      expect(result.metadata?.responseStatus).toBe(status);
      if (status === 'incomplete') {
        expect(result.metadata?.incompleteReason).toBe('max_output_tokens');
        expect(result.error).toContain('max_output_tokens');
      }
      expect(result.tokenUsage).toMatchObject({ total: 15, numRequests: 1 });
      expect(result.cost).toBeCloseTo(turnCost, 12);
      expect(callback).not.toHaveBeenCalled();
    },
  );

  it('retains partial output_text from an error without a response discriminator', async () => {
    respond.mockResolvedValue(
      reply('first', [], {
        object: undefined,
        error: { message: 'service failed', code: 'server_error' },
        output_text: 'partial',
      }),
    );
    const result = await provider().callApi('weather?');
    expect(result.error).toBe('service failed');
    expect(result.output).toBe('partial');
  });

  it.each([
    { refusal: '', expected: 'partial' },
    { refusal: 'Cannot help', expected: 'Cannot help' },
  ])('preserves terminal partial text with refusal "$refusal"', async ({ refusal, expected }) => {
    const message = text('partial');
    const response = reply(
      'first',
      [{ ...message, content: [...message.content, { type: 'refusal', refusal }] }, tool()],
      {
        status: 'failed',
        error: { message: 'service failed', code: 'server_error' },
      },
    );
    respond.mockResolvedValue(response);

    const result = await provider().callApi('weather?');

    expect(result).toMatchObject({ output: expected, error: 'service failed', isRefusal: true });
    expect(result.raw).toMatchObject(response);
    expect(result.tokenUsage).toMatchObject({ total: 15, numRequests: 1 });
    expect(callback).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledOnce();
  });

  it('preserves a parsed empty JSON string when retaining a terminal error', async () => {
    const response = reply('first', [text('""')], {
      status: 'failed',
      error: { message: 'service failed', code: 'server_error' },
    });
    respond.mockResolvedValue(response);

    const result = await provider({
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'text', schema: { type: 'string' } },
      },
    }).callApi('weather?');

    expect(result).toMatchObject({ output: '', error: 'service failed' });
    expect(result.isRefusal).not.toBe(true);
    expect(result.raw).toMatchObject(response);
    expect(callback).not.toHaveBeenCalled();
  });

  it('preserves a string service error and partial output without executing callbacks', async () => {
    const response = reply('first', [text('partial'), tool()], {
      error: 'service diagnostic',
    });
    respond.mockResolvedValue(response);

    const result = await provider().callApi('weather?');

    expect(result.error).toBe('service diagnostic');
    expect(result.output).toContain('partial');
    expect(result.raw).toMatchObject(response);
    expect(result.tokenUsage).toMatchObject({ total: 15, numRequests: 1 });
    expect(callback).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledOnce();
  });

  it('keeps completed refusals distinguishable from provider errors', async () => {
    respond.mockResolvedValue(
      reply('one', [
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'refusal', refusal: 'Cannot help' }],
        },
      ]),
    );
    const result = await provider().callApi('weather?');
    expect(result).toMatchObject({ output: 'Cannot help', isRefusal: true });
    expect(result.error).toBeUndefined();
  });

  it('reports empty output as an error and retains its usage', async () => {
    respond.mockResolvedValue(reply('one', []));
    const result = await provider().callApi('weather?');
    expect(result.error).toContain('Missing output array');
    expect(result.tokenUsage?.total).toBe(15);
  });

  it('sums usage details and separately priced models across all turns', async () => {
    const firstUsage = {
      input_tokens: 100,
      output_tokens: 30,
      total_tokens: 130,
      input_tokens_details: { cached_tokens: 40 },
      output_tokens_details: { reasoning_tokens: 10 },
    };
    const lastUsage = {
      input_tokens: 200,
      output_tokens: 40,
      total_tokens: 240,
      input_tokens_details: { cached_tokens: 60 },
      output_tokens_details: { reasoning_tokens: 20 },
    };
    respondWith(
      toolTurn({ usage: firstUsage, model: 'gpt-4.1' }),
      answer({ usage: lastUsage, model: 'gpt-5.6' }),
    );
    const result = await provider({ modelName: 'gpt-4.1' }).callApi('weather?');
    expect(result.tokenUsage).toMatchObject({
      prompt: 300,
      completion: 70,
      total: 370,
      cached: 100,
      numRequests: 2,
      completionDetails: { reasoning: 30, cacheReadInputTokens: 100 },
    });
    // gpt-5.6 charges $5 / $0.50 / $30 per million new input / cached input / output tokens.
    expect(result.cost).toBeCloseTo(380e-6 + 1930e-6, 12);
    expect(result.raw?.id).toBe('last');
    expect(result.raw?.usage).toEqual(lastUsage);
  });

  // JSON.parse turns 1e400 into Infinity. Serializing JS Infinity would put null on the wire.
  const { rawJSON } = JSON as typeof JSON & { rawJSON(value: string): unknown };
  it.each([
    [undefined, 10, 5, 15],
    [{ output_tokens: 5 }, 10, 10, 20],
    [{ input_tokens: 20 }, 30, 5, 35],
    [{ input_tokens: 10, total_tokens: 4 }, 20, 5, 25],
    [{ input_tokens: '10', output_tokens: 5 }, 10, 10, 20],
    [{ input_tokens: 10, output_tokens: -1 }, 20, 5, 25],
    [{ input_tokens: 10, output_tokens: rawJSON('1e400') }, 20, 5, 25],
    [{ input_tokens: null, output_tokens: null }, 10, 5, 15],
  ] as const)(
    'adds only known counts from %j to a complete final turn',
    async (partialUsage, prompt, completion, total) => {
      respondWith(toolTurn({ usage: partialUsage }), answer());
      const result = await provider().callApi('weather?');
      expect(result.tokenUsage).toMatchObject({ prompt, completion, total, numRequests: 2 });
      expect(result.metadata).toMatchObject({
        usageIncomplete: true,
        costIncomplete: true,
        knownCost: expect.closeTo(turnCost, 12),
      });
      expect(result.cost).toBeUndefined();
      expect(callback).toHaveBeenCalledOnce();
    },
  );

  const input = (details: Record<string, unknown>) => ({ input_tokens_details: details });
  const output = (details: Record<string, unknown>) => ({ output_tokens_details: details });

  it.each([
    { total_tokens: '15' },
    { total_tokens: null },
    { total_tokens: 0 },
    { total_tokens: 16 },
    { input_tokens_details: { cache_write_tokens: null } },
    { output_tokens_details: { reasoning_tokens: '2' } },
    { output_tokens_details: { accepted_prediction_tokens: -1 } },
    { output_tokens_details: { rejected_prediction_tokens: null } },
    { output_tokens_details: { reasoning_tokens: 6 } },
    { output_tokens_details: { accepted_prediction_tokens: 6 } },
    { output_tokens_details: { rejected_prediction_tokens: 6 } },
    { input_tokens_details: { cache_write_tokens: 11 } },
  ])('discards malformed reporting details %j while pricing both turns', async (details) => {
    respondWith(toolTurn({ usage: { ...usage, ...details } }), answer());
    const result = await provider().callApi('weather?');
    expect(result.output).toBe('done');
    expect(result.tokenUsage).toMatchObject({
      prompt: 20,
      completion: 10,
      total: 30,
      numRequests: 2,
    });
    expect(result.tokenUsage?.completionDetails).toBeUndefined();
    expect(result.metadata?.usageIncomplete).toBe(true);
    expect(result.metadata?.costIncomplete).toBeUndefined();
    expect(result.cost).toBeCloseTo(2 * turnCost, 12);
  });

  it('retains complete usage and both priced turns around an unknown served model', async () => {
    respondWith(
      toolTurn(),
      reply('second', [tool('call_two')], { model: 'custom-deployment' }),
      answer(),
    );
    const result = await provider().callApi('weather?');
    expect(result.tokenUsage).toMatchObject({ total: 45, numRequests: 3 });
    expect(result.metadata?.usageIncomplete).toBeUndefined();
    expect(result.metadata?.costIncomplete).toBe(true);
    expect(result.metadata?.knownCost).toBeCloseTo(2 * turnCost, 12);
    expect(result.cost).toBeUndefined();
  });

  it.each([
    {
      name: 'overlapping prediction partitions',
      details: output({
        reasoning_tokens: 2,
        accepted_prediction_tokens: 3,
        rejected_prediction_tokens: 3,
      }),
      expected: { reasoning: 2, acceptedPrediction: 0, rejectedPrediction: 0 },
      incomplete: true,
      cost: turnCost,
    },
    {
      name: 'overlapping cache reads and writes',
      details: input({ cached_tokens: 6, cache_write_tokens: 5 }),
      expected: { cacheReadInputTokens: 6, cacheCreationInputTokens: 0 },
      incomplete: true,
      cost: 51e-6,
    },
    {
      name: 'exact cache and prediction partitions with reasoning',
      details: {
        ...input({ cached_tokens: 6, cache_write_tokens: 4 }),
        ...output({
          reasoning_tokens: 5,
          accepted_prediction_tokens: 3,
          rejected_prediction_tokens: 2,
        }),
      },
      expected: {
        cacheReadInputTokens: 6,
        cacheCreationInputTokens: 4,
        reasoning: 5,
        acceptedPrediction: 3,
        rejectedPrediction: 2,
      },
      incomplete: undefined,
      cost: 51e-6,
    },
  ])('reports valid counts and cost for $name', async ({ details, expected, incomplete, cost }) => {
    respondWith(answer({ usage: { ...usage, ...details } }));
    const result = await provider().callApi('weather?');
    expect(result.tokenUsage?.completionDetails).toMatchObject(expected);
    expect(result.metadata?.usageIncomplete).toBe(incomplete);
    expect(result.metadata?.costIncomplete).toBeUndefined();
    expect(result.cost).toBeCloseTo(cost, 12);
  });

  it('discards malformed detail counts before accumulating later valid details', async () => {
    respondWith(
      toolTurn({
        usage: {
          ...usage,
          input_tokens_details: { cached_tokens: '3' },
          output_tokens_details: {
            reasoning_tokens: '2',
            accepted_prediction_tokens: -1,
            rejected_prediction_tokens: null,
          },
        },
      }),
      answer({
        usage: {
          ...usage,
          input_tokens_details: { cached_tokens: 4, cache_write_tokens: 1 },
          output_tokens_details: {
            reasoning_tokens: 2,
            accepted_prediction_tokens: 1,
            rejected_prediction_tokens: 2,
          },
        },
      }),
    );
    const result = await provider().callApi('weather?');
    expect(result.tokenUsage).toMatchObject({
      prompt: 20,
      completion: 10,
      total: 30,
      cached: 4,
      numRequests: 2,
      completionDetails: {
        reasoning: 2,
        acceptedPrediction: 1,
        rejectedPrediction: 2,
        cacheReadInputTokens: 4,
        cacheCreationInputTokens: 1,
      },
    });
    expect(result.metadata).toMatchObject({ usageIncomplete: true, costIncomplete: true });
  });

  // Each cached modality needs both a cache-read parent and its modality parent.
  // With only one input modality, pricing can infer an omitted cached breakdown.
  const mixedInput = { audio_tokens: 4, image_tokens: 4, cached_tokens: 5 }; // 2 text tokens
  const fullyCachedAudio = { audio_tokens: 8, cached_tokens: 10 };

  it.each([
    input({ cached_tokens: null }),
    input({ audio_tokens: null }),
    input({ image_tokens: -1 }),
    output({ audio_tokens: null }),
    output({ image_tokens: '2' }),
    input({ cached_tokens: 4, audio_tokens: 4, cached_tokens_details: { audio_tokens: -1 } }),
    input({ cached_tokens: 4, image_tokens: 4, cached_tokens_details: { image_tokens: null } }),
    input({ cached_tokens: 11 }),
    input({ audio_tokens: 6, image_tokens: 5 }),
    output({ audio_tokens: 3, image_tokens: 3 }),
    input({ cached_tokens: 5, audio_tokens: 2, cached_tokens_details: { audio_tokens: 3 } }),
    input({ cached_tokens: 5, image_tokens: 2, cached_tokens_details: { image_tokens: 3 } }),
    input({
      ...mixedInput,
      cached_tokens: 3,
      cached_tokens_details: { audio_tokens: 2, image_tokens: 2 },
    }),
    input({ audio_tokens: 2, cached_tokens_details: { audio_tokens: 2 } }),
    input({ image_tokens: 2, cached_tokens_details: { image_tokens: 2 } }),
    input({ cached_tokens: 2, cached_tokens_details: { audio_tokens: 2 } }),
    input({ cached_tokens: 2, cached_tokens_details: { image_tokens: 2 } }),
    input(mixedInput),
    input({ ...mixedInput, cached_tokens_details: { audio_tokens: 1 } }),
    input({ ...mixedInput, cached_tokens_details: { image_tokens: 1 } }),
    input({ ...mixedInput, cached_tokens_details: { audio_tokens: 1, image_tokens: 1 } }),
    input({ ...fullyCachedAudio, cached_tokens_details: { audio_tokens: 0 } }),
  ])(
    'excludes cost for invalid pricing details %j while retaining the later cost',
    async (details) => {
      respondWith(toolTurn({ usage: { ...usage, ...details } }), answer());
      const result = await provider().callApi('weather?');
      expect(result.output).toBe('done');
      expect(result.tokenUsage).toMatchObject({
        prompt: 20,
        completion: 10,
        total: 30,
        numRequests: 2,
      });
      expect(result.metadata).toMatchObject({ usageIncomplete: true, costIncomplete: true });
      expect(result.metadata?.knownCost).toBeCloseTo(turnCost, 12);
      expect(result.cost).toBeUndefined();
    },
  );

  // gpt-realtime prices input text/audio/image separately ($4/$32/$5 per million,
  // $0.40/$0.40/$0.50 cached). Output costs $16, or $64 for audio.
  // gpt-image-2 costs $1.25 per million cached text inputs and $10/$30 for text/image outputs.
  it.each([
    [input({ ...mixedInput, cached_tokens_details: { audio_tokens: 3 } }), 134e-6],
    [input({ ...mixedInput, cached_tokens_details: { image_tokens: 3 } }), 215.3e-6],
    [
      input({ ...mixedInput, cached_tokens_details: { audio_tokens: 1, image_tokens: 2 } }),
      188.2e-6,
    ],
    [
      {
        ...input({
          cached_tokens: 10,
          audio_tokens: 4,
          image_tokens: 6,
          cached_tokens_details: { audio_tokens: 4, image_tokens: 6 },
        }),
        ...output({ audio_tokens: 2, image_tokens: 3 }),
      },
      180.6e-6,
    ],
    [input({ cached_tokens: 5, audio_tokens: 8 }), 242e-6],
    [
      input({ cached_tokens: 5, audio_tokens: 8, cached_tokens_details: { audio_tokens: 3 } }),
      242e-6,
    ],
    [input({ cached_tokens: 5, image_tokens: 8 }), 107.3e-6],
    [input({ cached_tokens_details: { audio_tokens: 0, image_tokens: 0 } }), 120e-6],
    [{ ...input({ cached_tokens: 10 }), ...output({ image_tokens: 2 }) }, 102.5e-6, 'gpt-image-2'],
  ] as const)(
    'prices valid counts at partition boundaries %j',
    async (details, cost, model: string = 'gpt-realtime') => {
      respond.mockResolvedValue(
        answer({ model, usage: { input_tokens: 10, output_tokens: 5, ...details } }),
      );
      const result = await provider().callApi('weather?');
      expect(result.tokenUsage).toMatchObject({ prompt: 10, completion: 5, total: 15 });
      expect(result.metadata?.usageIncomplete).toBeUndefined();
      expect(result.metadata?.costIncomplete).toBeUndefined();
      expect(result.cost).toBeCloseTo(cost, 12);
    },
  );

  it.each([undefined, 0])('reports zero cost for zero parents with total %s', async (total) => {
    respond.mockResolvedValue(
      answer({
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          total_tokens: total,
          ...input({ cached_tokens: 0, cache_write_tokens: 0, audio_tokens: 0, image_tokens: 0 }),
          ...output({
            audio_tokens: 0,
            image_tokens: 0,
            reasoning_tokens: 0,
            accepted_prediction_tokens: 0,
            rejected_prediction_tokens: 0,
          }),
        },
      }),
    );
    const result = await provider().callApi('weather?');
    expect(result.tokenUsage).toMatchObject({ prompt: 0, completion: 0, total: 0 });
    expect(result.metadata?.usageIncomplete).toBeUndefined();
    expect(result.metadata?.costIncomplete).toBeUndefined();
    expect(result.cost).toBe(0);
  });

  it('retains known usage and rate-limit metadata when a later SDK request fails', async () => {
    respondWith(
      toolTurn(),
      Response.json(
        { error: { code: 'rate_limit_exceeded', message: 'rate limited' } },
        { status: 429, headers: { 'retry-after': '3' } },
      ),
    );
    const result = await provider({ retryOptions: { maxRetries: 0 } }).callApi('weather?');
    expect(result.error).toContain('Rate limit');
    expect(result.tokenUsage).toMatchObject({ total: 15, numRequests: 2 });
    expect(result.metadata).toMatchObject({
      http: { status: 429, headers: { 'retry-after': '3' } },
      usageIncomplete: true,
      costIncomplete: true,
    });
    expect(result.metadata?.knownCost).toBeCloseTo(turnCost, 12);
  });

  it('retains usage and cost when a callback consumes the loop budget', async () => {
    vi.useFakeTimers();
    respond.mockResolvedValue(toolTurn());
    callback.mockImplementation(async () => {
      vi.advanceTimersByTime(100);
      return 'late';
    });
    const result = await provider({ maxPollTimeMs: 1000 }).callApi('weather?', {
      prompt: { config: { maxPollTimeMs: 100 } },
    } as any);
    expect(result.error).toContain('tool-calling loop timed out after 100ms');
    expect(result.tokenUsage).toMatchObject({ total: 15, numRequests: 1 });
    expect(result.cost).toBeCloseTo(turnCost, 12);
    expect(respond).toHaveBeenCalledOnce();
  });

  it.each(['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol'])(
    'applies %s Responses settings across tool continuations',
    async (model) => {
      respond
        .mockResolvedValueOnce(reply('first', [tool()], { model }))
        .mockResolvedValueOnce(reply('last', [text('done')], { model }));
      const result = await provider({
        modelName: model,
        reasoning: { effort: 'high', summary: 'auto' },
        temperature: 1,
        prompt_cache_key: 'weather',
        prompt_cache_options: { mode: 'explicit', ttl: '12h' },
        cost: 0.01,
      }).callApi('weather?', { prompt: { config: { reasoning_effort: 'max' } } } as any);

      expect(result.output).toBe('done');
      expect(result.cost).toBeCloseTo(0.3);
      expect(respond).toHaveBeenCalledTimes(2);
      for (const [body] of respond.mock.calls) {
        expect(body).toMatchObject({
          agent_reference: { name: agent.name, type: 'agent_reference' },
          model,
          reasoning: { effort: 'max', summary: 'auto' },
          prompt_cache_key: 'weather',
          prompt_cache_options: { mode: 'explicit', ttl: '12h' },
        });
        expect(body).not.toHaveProperty('temperature');
        expect(body).not.toHaveProperty('cost');
      }
    },
  );
  it('validates the model selected by passthrough before calling the agent', async () => {
    const invocation = provider({
      modelName: 'previous-deployment',
      passthrough: { model: 'gpt-6.2-sol', reasoning: { effort: 'none' } },
    }).callApi('weather?');
    await expect(invocation).rejects.toThrow('GPT-6.2 Sol supports reasoning effort');
    expect(respond).not.toHaveBeenCalled();
  });
  it('grades the root answer and omits incomplete pricing for hosted tool use', async () => {
    respond.mockResolvedValue(
      reply(
        'last',
        [
          { ...text('working'), phase: 'commentary', agent: { agent_name: '/root' } },
          {
            ...text('worker answer'),
            phase: 'final_answer',
            agent: { agent_name: '/root/worker' },
          },
          { type: 'web_search_call' },
          { ...text('done'), phase: 'final_answer', agent: { agent_name: '/root' } },
        ],
        { model: 'gpt-6.2-sol' },
      ),
    );
    const result = await provider({
      cost: 0.01,
      passthrough: { multi_agent: { enabled: true } },
    }).callApi('weather?');
    expect(result.output).toBe('done');
    expect(result.cost).toBeUndefined();
    expect(result.metadata?.costIncomplete).toBe(true);
  });
  it('isolates raw grading verdicts from the normalized response cache', async () => {
    const raw = '{"pass":true,"pass":false,"reason":"conflicting"}';
    respond.mockResolvedValue(reply('last', [text(raw)]));
    const grader = provider({
      functionToolCallbacks: undefined,
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'verdict', schema: { type: 'object' } },
      },
    });
    const ctx = { vars: {}, prompt: { raw: 'Grade', label: 'grade' }, preserveGradingText: true };
    expect((await grader.callApi('Grade')).output).toEqual({ pass: false, reason: 'conflicting' });
    expect((await grader.callApi('Grade', ctx)).output).toBe(raw);
    expect(await grader.callApi('Grade', ctx)).toMatchObject({ output: raw, cached: true });
    expect(await grader.callApi('Grade')).toMatchObject({
      output: { pass: false, reason: 'conflicting' },
      cached: true,
    });
    expect(respond).toHaveBeenCalledTimes(2);
  });

  it('keeps cached cost estimates scoped to configured token prices', async () => {
    respond.mockResolvedValue(reply('last', [text('done')], { model: 'gpt-6.2-astra' }));
    const price = (cost: number) =>
      provider({ cost, functionToolCallbacks: undefined }).callApi('same');
    expect((await price(1)).cost).toBe(15);
    expect((await price(2)).cost).toBe(30);
    expect(await price(2)).toMatchObject({ cost: 30, cached: true });
    expect(respond).toHaveBeenCalledTimes(2);
  });
});
