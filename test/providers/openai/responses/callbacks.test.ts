import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import cliState from '../../../../src/cliState';
import logger from '../../../../src/logger';
import { createResponseMessage } from '../../../factories/literalFixtures';
import { createTempDir, removeTempDir } from '../../../util/utils';
import { http, reply, responses } from './setup';

const call = { type: 'function_call', name: 'lookup', arguments: '{"city":"Paris"}' };
const lookup = async (args: string) => 'Weather for ' + JSON.parse(args).city;

describe('Responses callbacks', () => {
  const grading = { isGrading: true, prompt: { raw: 'Weather?', label: 'llm-rubric' }, vars: {} };

  const progress = { type: 'output_text', text: 'Checking the answer. ' };
  it.each([call, { type: 'message', role: 'assistant', content: [progress, call] }])(
    'keeps the configured grading callback for $type',
    async (item) => {
      const verdict = '{"pass":true,"score":1}';
      const lookup = vi.fn().mockResolvedValue(verdict);
      reply({ output: [{ type: 'web_search_call' }, createResponseMessage(progress.text), item] });
      const grader = responses({ functionToolCallbacks: { lookup } });
      expect((await grader.callApi('Weather?', grading)).output).toBe(verdict);
      expect(lookup).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { output: [call, createResponseMessage(progress.text), call] },
    { output: [{ type: 'message', role: 'assistant', content: [progress, call, progress, call] }] },
  ])('preserves competing callback answers for the grader to reject', async ({ output }) => {
    const lookup = vi
      .fn()
      .mockResolvedValueOnce('{"pass":false}')
      .mockResolvedValueOnce('{"pass":true}');
    reply({ output });
    const grader = responses({ functionToolCallbacks: { lookup } });
    expect((await grader.callApi('Weather?', grading)).output).toBe(
      '{"pass":false}\n{"pass":true}',
    );
  });

  it.each([
    ['{"pass":false}', '{"pass":true}'],
    ['{"pass":true}', '{"pass":false}'],
    ['(D) Contradiction', '(A) Agreement'],
  ])('keeps %s alongside a conflicting callback result', async (assistant, verdict) => {
    const message = createResponseMessage(assistant);
    const grader = responses({ functionToolCallbacks: { lookup: async () => verdict } });
    for (const output of [
      [message, call],
      [{ ...message, phase: 'final_answer' }, call],
      [{ ...message, content: [...message.content, call] }],
    ]) {
      reply({ output });
      expect((await grader.callApi('Weather?', grading)).output).toBe(
        [assistant, verdict].join('\n'),
      );
    }
  });

  it('does not replace a grade with a status update or failed call', async () => {
    const lookup = vi.fn();
    const verdict = '{"pass":false}';
    reply({
      output: [
        createResponseMessage(verdict),
        { ...call, status: 'completed', arguments: '{}' },
        { ...call, status: 'failed' },
      ],
    });
    const grader = responses({ functionToolCallbacks: { lookup } });
    expect((await grader.callApi('Weather?', grading)).output).toBe(verdict);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('ignores unhandled calls when grading the assistant answer', async () => {
    const verdict = '{"pass":false}';
    reply({ output: [{ ...call, pass: true }, createResponseMessage(verdict)] });
    expect((await responses().callApi('Weather?', grading)).output).toBe(verdict);
  });

  it('does not grade the original call after a callback failure', async () => {
    const lookup = vi.fn().mockRejectedValue(new Error('failed'));
    reply({ output: [{ ...call, pass: true }] });
    const grader = responses({ functionToolCallbacks: { lookup } });
    expect((await grader.callApi('Weather?', grading)).output).toBe('');
    expect(lookup).toHaveBeenCalledOnce();
  });

  it('renders callback results between reasoning and assistant text', async () => {
    reply({
      output: [
        { type: 'reasoning', summary: [{ text: 'Check city' }, { text: 'Get forecast' }] },
        call,
        createResponseMessage('Sunny'),
      ],
    });
    const result = await responses({ functionToolCallbacks: { lookup } }).callApi('Weather?');
    expect(result.output).toBe('Reasoning: Check city\nGet forecast\nWeather for Paris\nSunny');
    expect(result.error).toBeUndefined();
  });

  it('reuses a named file callback and permits a default fallback for missing names', async ({
    onTestFinished,
  }) => {
    const base = createTempDir();
    onTestFinished(() => removeTempDir(base));
    writeFileSync(
      path.join(base, 'weather.cjs'),
      `
      module.exports = {
        get forecast() {
          let count = 0;
          return args => ++count + ' ' + JSON.parse(args).city;
        }
      };
    `,
    );
    writeFileSync(
      path.join(base, 'fallback.cjs'),
      "module.exports = () => 'default'; module.exports.forecast = () => 'named';",
    );
    const ref = 'file://fallback.cjs';
    const provider = responses({
      functionToolCallbacks: {
        lookup: 'file://weather.cjs:forecast',
        named: ref + ':forecast',
        missing: ref + ':missing',
        other: ref,
      },
    });
    await cliState.withBasePath(base, async () => {
      reply({
        output: [
          call,
          { ...call, name: 'named' },
          { ...call, name: 'missing' },
          { ...call, name: 'other' },
        ],
      });
      expect((await provider.callApi('Forecast')).output).toBe('1 Paris\nnamed\ndefault\ndefault');
      reply({ output: [{ ...call, arguments: '{"city":"Lyon"}' }] });
      expect((await provider.callApi('Forecast')).output).toBe('2 Lyon');
    });
  });

  it.each(['..', '../missing.cjs'])(
    'warns with the guard setting when %s escapes its base',
    async (ref) => {
      vi.stubEnv('PROMPTFOO_DISABLE_CALLBACK_PATH_GUARD', undefined);
      const warn = vi.spyOn(logger, 'warn');
      reply({ output: [call] });
      const result = await responses({
        functionToolCallbacks: { lookup: 'file://' + ref },
      }).callApi('Forecast');
      expect(JSON.parse(result.output)).toEqual(call);
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /lookup.*Path traversal rejected.*PROMPTFOO_DISABLE_CALLBACK_PATH_GUARD/,
        ),
      );
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("'" + ref + "'"));
    },
  );

  it('executes a function embedded in an assistant message', async () => {
    reply({ output: [{ type: 'message', role: 'assistant', content: [call] }] });
    const result = await responses({ functionToolCallbacks: { lookup } }).callApi('Weather?');
    expect(result.output).toBe('Weather for Paris');
    expect(result.error).toBeUndefined();
  });

  it('returns the original call if the callback throws', async () => {
    const malformed = { ...call, arguments: 'invalid json', call_id: 'call_123' };
    reply({ output: [malformed] });
    const result = await responses({ functionToolCallbacks: { lookup } }).callApi('Weather?');
    expect(JSON.parse(result.output)).toEqual(malformed);
    expect(result.error).toBeUndefined();
  });

  it('executes the real call once and reports the completed empty status update', async () => {
    const callback = vi.fn(lookup);
    reply({
      output: [
        { ...call, id: 'fc_123', status: 'completed' },
        { ...call, id: 'fc_456', status: 'completed', arguments: '{}' },
      ],
    });
    const result = await responses({
      tools: [
        {
          type: 'function',
          function: {
            name: 'lookup',
            parameters: {
              type: 'object',
              properties: { city: { type: 'string' } },
              required: ['city'],
            },
          },
        },
      ],
      tool_choice: 'auto',
      functionToolCallbacks: { lookup: callback },
    }).callApi('Weather?');
    expect(callback).toHaveBeenCalledOnce();
    const [weather, update] = result.output.split('\n');
    expect(weather).toBe('Weather for Paris');
    expect(JSON.parse(update)).toMatchObject({
      type: 'function_call',
      name: 'lookup',
      status: 'no_arguments_provided',
      note: expect.stringContaining('Responses API tool format'),
    });
    expect(result.error).toBeUndefined();
  });

  it.each([{ arguments: '{}' }, { arguments: '', status: 'completed' }])(
    'executes a call with %j',
    async (fields) => {
      reply({ output: [{ ...call, ...fields }] });
      const result = await responses({
        functionToolCallbacks: { lookup: async (args) => JSON.parse(args).city ?? 'Unknown' },
      }).callApi('Weather?');
      expect(result.output).toBe('Unknown');
      expect(result.error).toBeUndefined();
    },
  );
});

describe('Responses tool execution status', () => {
  const usage = { input_tokens: 10, output_tokens: 8, total_tokens: 18 };
  const partial = {
    id: 'resp_unfinished',
    model: 'gpt-4.1',
    status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
    usage,
  };
  const root = { agent_name: '/root' };
  const child = { agent_name: '/root/research' };

  async function execute(data: Record<string, unknown>, multiAgent = false) {
    reply(data);
    const lookup = vi.fn(async (args: string) => 'result ' + args);
    const provider = responses(
      {
        functionToolCallbacks: { lookup },
        ...(multiAgent && { passthrough: { multi_agent: { enabled: true } } }),
      },
      multiAgent ? 'gpt-6.2-sol' : 'gpt-4.1',
    );
    const result = await provider.callApi('Get status');
    expect(result.error).toBeUndefined();
    expect(result.raw).toEqual(data);
    expect(http).toHaveBeenCalledOnce();
    return { result, calls: lookup.mock.calls.map(([args]) => args) };
  }

  it('returns pending multi-agent tool outputs in call order when the root has no final answer', async () => {
    const first = {
      ...call,
      arguments: '{}',
      status: 'completed',
      call_id: 'call_123',
      agent: child,
    };
    const second = { ...first, name: 'status', call_id: 'call_456', agent: root };
    const { result, calls } = await execute({ status: 'completed', output: [first, second] }, true);
    expect(result.output).toBe('result {}\n' + JSON.stringify(second));
    expect(calls).toEqual(['{}']);
  });

  it('grades the root final answer while running callbacks for subagents', async () => {
    const refusal = { type: 'refusal', refusal: 'Subagent refused' };
    const output = [
      { ...call, arguments: '{"id":1}', agent: child },
      {
        type: 'message',
        role: 'assistant',
        content: [refusal],
        agent: child,
        phase: 'final_answer',
      },
      { ...createResponseMessage('Checking'), agent: root, phase: 'commentary' },
      { ...createResponseMessage('Done'), agent: root, phase: 'final_answer' },
    ];
    const usage = { input_tokens: 30, output_tokens: 15 };
    const { result, calls } = await execute({ output, usage }, true);
    expect(calls).toEqual(['{"id":1}']);
    expect(result.output).toBe('Done');
    expect(result.isRefusal).toBeUndefined();
    expect(result.tokenUsage?.total).toBe(45);
  });

  it.each([true, false])(
    'executes only the completed sibling and retains partial text (unfinished first %s)',
    async (unfinishedFirst) => {
      const unfinished = { ...call, status: 'incomplete', arguments: '{"city":"Lyon"}' };
      const complete = { ...call, status: 'completed' };
      const tools = unfinishedFirst ? [unfinished, complete] : [complete, unfinished];
      const output = [createResponseMessage('Partial text'), ...tools];
      const { result, calls } = await execute({ ...partial, output });
      const texts = [JSON.stringify(unfinished), 'result ' + complete.arguments];
      expect(result.output).toBe(
        ['Partial text', ...(unfinishedFirst ? texts : texts.reverse())].join('\n'),
      );
      expect(calls).toEqual([complete.arguments]);
      expect(result).toMatchObject({
        finishReason: 'length',
        tokenUsage: { prompt: 10, completion: 8, total: 18 },
        metadata: {
          responseId: 'resp_unfinished',
          model: 'gpt-4.1',
          responseStatus: 'incomplete',
          incompleteReason: 'max_output_tokens',
        },
      });
      expect(result.cost).toBeCloseTo(0.000084, 10);
    },
  );

  it.each([
    ['completed', 'incomplete'],
    ['completed', 'in_progress'],
    ['incomplete', undefined],
    ['in_progress', undefined],
  ])(
    'retains the unfinished call when response is %s and call is %s',
    async (status, callStatus) => {
      const item = { ...call, id: 'fc_unfinished', call_id: 'call_unfinished', status: callStatus };
      const { result, calls } = await execute({ status, output: [item], usage });
      expect(result.output).toBe(JSON.stringify(item));
      expect(calls).toEqual([]);
    },
  );

  it.each([
    ['function_call', 'incomplete', undefined, undefined, false],
    ['tool_use', 'incomplete', undefined, undefined, false],
    ['function_call', 'in_progress', undefined, undefined, false],
    ['tool_use', 'completed', 'incomplete', undefined, false],
    ['tool_use', 'completed', 'in_progress', undefined, false],
    ['function_call', 'incomplete', 'completed', undefined, true],
    ['tool_use', 'incomplete', 'incomplete', 'completed', true],
    ['tool_use', undefined, undefined, undefined, true],
    ['function_call', undefined, undefined, 'completed', true],
    ['function_call', 'completed', 'completed', 'incomplete', false],
    ['function_call', 'completed', 'completed', 'in_progress', false],
    ['tool_use', 'completed', 'completed', 'incomplete', false],
    ['tool_use', 'completed', 'completed', 'in_progress', false],
  ] as const)(
    'uses the nearest status for nested %s within response %s, message %s and call %s',
    async (type, status, messageStatus, callStatus, runs) => {
      const args = callStatus === 'completed' ? '{}' : call.arguments;
      const item = { ...call, type, status: callStatus, arguments: args };
      const content = [
        { type: 'output_text', text: 'Before ' },
        item,
        { type: 'output_text', text: ' after' },
      ];
      const message = { type: 'message', role: 'assistant', status: messageStatus, content };
      const { result, calls } = await execute({ status, output: [message] });
      expect(calls).toEqual(runs ? [args] : []);
      expect(result.output).toBe(
        (runs ? 'result ' + args : 'Before ' + JSON.stringify(item)) + ' after',
      );
    },
  );
});
