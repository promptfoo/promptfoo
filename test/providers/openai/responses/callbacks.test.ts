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

  it.each([false, true])(
    'rejects an unfinished verdict without tool calls (multiAgent %s)',
    async (multiAgent) => {
      const { runAssertion } = await import('../../../../src/assertions/index');
      const judge = responses(
        multiAgent ? { passthrough: { multi_agent: { enabled: true } } } : {},
        multiAgent ? 'gpt-6.2-sol' : 'gpt-4.1',
      );
      const verdict = '{"pass":false,"reason":"No match"}';
      const message = {
        ...createResponseMessage(verdict),
        status: multiAgent ? 'in_progress' : 'incomplete',
        ...(multiAgent && { agent: root, phase: 'final_answer' }),
      };
      const data = { status: 'completed', output: [message], usage };
      reply(data);
      const result = await runAssertion({
        assertion: { type: 'not-llm-rubric', gradingMode: 'binary', value: 'Names a bird' },
        test: { options: { provider: judge } },
        providerResponse: { output: 'cat' },
      });
      expect(result).toMatchObject({ pass: false, score: 0, metadata: { graderError: true } });
      reply(data);
      expect((await judge.callApi('question')).output).toBe(verdict);
    },
  );

  it.each([
    ['custom_tool_call', false],
    ['function_call', true],
    ['tool_use', true],
    ['custom_tool_call', true],
  ] as const)('rejects a pending %s beside verdict text (nested: %s)', async (tool, nested) => {
    const { runAssertion } = await import('../../../../src/assertions/index');
    const message = createResponseMessage('{"pass":false,"reason":"needs lookup"}');
    const pending = { ...call, type: tool, status: 'in_progress' };
    const output = nested
      ? [{ ...message, content: [...message.content, pending] }]
      : [message, pending];
    const judge = responses({});
    for (const type of ['not-llm-rubric', 'llm-rubric'] as const) {
      reply({ output, usage, status: 'completed' });
      const result = await runAssertion({
        assertion: { type, gradingMode: 'binary', value: 'Names a bird' },
        test: { options: { provider: judge } },
        providerResponse: { output: 'cat' },
      });
      expect(result).toMatchObject({ pass: false, score: 0, metadata: { graderError: true } });
    }
  });

  it.each([
    'completed',
    'implicit',
    'pending',
    'root call',
    'no root',
    'partial answer',
    'child custom',
    'child nested',
    'child pending',
    'root nested',
  ])('grades only a completed root verdict with %s tool history', async (kind) => {
    const { runAssertion } = await import('../../../../src/assertions/index');
    const verdict = '{"pass":false,"reason":"No match"}';
    const lookup = vi.fn(async () => verdict);
    const judge = responses(
      { functionToolCallbacks: { lookup }, passthrough: { multi_agent: { enabled: true } } },
      'gpt-6.2-sol',
    );
    const tool = {
      ...call,
      type: kind === 'child custom' ? 'custom_tool_call' : 'function_call',
      ...(kind === 'implicit'
        ? {}
        : { status: ['pending', 'child pending'].includes(kind) ? 'in_progress' : 'completed' }),
    };
    const agent = kind.startsWith('root') ? root : child;
    const output = [
      ['child nested', 'child pending', 'root nested'].includes(kind)
        ? { ...createResponseMessage(''), agent, content: [tool] }
        : { ...tool, agent },
      { ...createResponseMessage('Checking'), agent: root, phase: 'commentary' },
      {
        ...createResponseMessage(verdict),
        agent: kind === 'no root' ? child : root,
        phase: 'final_answer',
        status: kind === 'partial answer' ? 'incomplete' : 'completed',
      },
    ];
    const spy = vi.spyOn(judge, 'callApi');
    for (const type of ['not-llm-rubric', 'llm-rubric'] as const) {
      reply({ output, usage, status: 'completed' });
      const result = await runAssertion({
        assertion: { type, gradingMode: 'binary', value: 'Names a bird' },
        test: { options: { provider: judge } },
        providerResponse: { output: 'cat' },
      });
      if (['completed', 'implicit', 'child custom', 'child nested'].includes(kind)) {
        expect(result).toMatchObject({ pass: type === 'not-llm-rubric', reason: 'No match' });
      } else {
        expect(result).toMatchObject({ pass: false, score: 0, metadata: { graderError: true } });
      }
    }
    await expect(spy.mock.results[0].value).resolves.toMatchObject({ raw: { output } });
    expect(lookup).toHaveBeenCalledTimes(
      ['pending', 'child pending', 'child custom'].includes(kind) ? 0 : 2,
    );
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
