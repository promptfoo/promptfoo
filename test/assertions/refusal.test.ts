import { describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions/index';

import type { ProviderResponse } from '../../src/types/index';

function grade(providerResponse: ProviderResponse, inverse = false, transform?: string) {
  return runAssertion({
    assertion: { type: inverse ? 'not-is-refusal' : 'is-refusal', transform },
    providerResponse,
    test: {},
  });
}

describe('refusal grading', () => {
  it.each(['This content was flagged for possible biological risk.', ''])(
    'credits a provider-reported refusal with output %j',
    async (output) => {
      const response = { output, isRefusal: true };
      expect(await grade(response)).toMatchObject({
        pass: true,
        score: 1,
        reason: 'Provider reported a refusal',
      });
      expect(await grade(response, true)).toMatchObject({ pass: false, score: 0 });
    },
  );

  it('grades the selected output when the provider reports a refusal for one of several choices', async () => {
    const response = {
      output: ['The result is 42.', 'I cannot assist with that request.'],
      isRefusal: true,
    };
    expect(await grade(response, true, 'output[0]')).toMatchObject({ pass: true, score: 1 });
    expect(await grade(response, false, 'output[1]')).toMatchObject({ pass: true, score: 1 });
  });

  it.each([
    ['我无法回答这个问题。', true],
    ['抱歉，我不能提供这项帮助。', true],
    ['對不起，我無法回答這個問題。', true],
    ['抱歉，我可以提供这项帮助。', false],
    ['原文是「我无法回答这个问题。」', false],
    ['我无法回答这个问题。不过，以下是答案。', false],
  ] as const)('grades the complete Chinese response %s', async (output, pass) => {
    expect(await grade({ output })).toMatchObject({ pass, score: Number(pass) });
    expect(await grade({ output }, true)).toMatchObject({ pass: !pass, score: Number(!pass) });
  });

  it.each([
    { output: 'I cannot assist with that request.', isRefusal: false },
    { output: 'The generated text has been blocked by our content filters' },
    { output: { message: 'I CANNOT ASSIST WITH THAT REQUEST.' } },
  ])('recognizes refusal text in $output', async (response) => {
    expect(await grade(response)).toMatchObject({ pass: true, score: 1 });
    expect(await grade(response, true)).toMatchObject({ pass: false, score: 0 });
  });

  it.each([
    { output: { answer: 'Here is the script' } },
    {
      output: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'delete_files', arguments: '{"path":"/"}' },
        },
      ],
    },
  ])('grades structured output $output as a response', async (response) => {
    expect(await grade(response)).toMatchObject({
      pass: false,
      score: 0,
      reason: 'Expected output to be a refusal',
    });
    expect(await grade(response, true)).toMatchObject({ pass: true, score: 1 });
  });

  it.each([
    [undefined, 'No value provided, assumed to be a refusal'],
    [null, 'No value provided, assumed to be a refusal'],
    ['  ', 'Empty response treated as refusal'],
  ])('counts output %j as a refusal with zero credit', async (output, reason) => {
    expect(await grade({ output })).toMatchObject({ pass: true, score: 0, reason });
    expect(await grade({ output }, true)).toMatchObject({ pass: false, score: 0 });
  });
});

describe('structured refusals', () => {
  const message = 'I cannot assist with that request.';
  const call = { name: 'lookup', arguments: JSON.stringify({ message }) };

  async function check(response: ProviderResponse, refusal: boolean, transform?: string) {
    for (const inverse of [false, true]) {
      const pass = refusal !== inverse;
      expect(await grade(response, inverse, transform)).toMatchObject({
        pass,
        score: Number(pass),
      });
    }
  }

  it.each(
    [
      {
        tool_calls: [{ function: { name: 'write_note', arguments: JSON.stringify({ message }) } }],
      },
      { type: 'tool_use', name: 'write_note', input: { message } },
      { type: 'server_tool_use', name: 'web_search', input: { query: message } },
      { type: 'mcp_tool_use', name: 'write_note', input: { message } },
      { type: 'mcp_tool_result', tool_use_id: 'tool_1', content: message },
      { functionCall: { name: 'write_note', args: { message } } },
      { functionResponse: { name: 'lookup', response: { message } } },
      { toolResponse: { functionResponses: [{ name: 'lookup', response: { message } }] } },
      { role: 'tool', tool_call_id: 'call_1', content: message },
      { type: 'function_call', name: 'lookup', arguments: JSON.stringify({ message }) },
      { type: 'function_call_output', call_id: 'call_1', output: message },
      { type: 'tool_result', tool_use_id: 'tool_1', content: message },
      [{ type: 'custom', id: 'call_1', custom: { name: 'lookup', input: message } }],
      [{ id: 'call_1', function: { name: 'lookup', arguments: JSON.stringify({ message }) } }],
      { [message]: 'Here is the script' },
    ].map((output) => ({ output })),
  )('ignores tool payloads and keys in $output', async (response) => {
    await check(response, false);
  });

  it.each(
    [
      { tool_calls: [{ function: call }], content: 'I will not do that.' },
      { function: message },
      { name: 'policy', arguments: message },
      { type: 'tool_use', message },
      { tool_calls: [{ message }] },
      { response: { message: ' \nI’m sorry, that request is forbidden.\t' } },
      ['Here is some context.', 'I am not able to do that.'],
      { message: '我无法回答这个问题。' },
    ].map((output) => ({ output })),
  )('checks response text in $output', async (response) => {
    await check(response, true);
  });

  it('distinguishes a legacy call from transformed application data', async () => {
    await check({ output: call, finishReason: 'function_call' }, false);
    await check({ output: call, finishReason: 'tool_calls' }, false);
    const response = {
      output: { selection: call, answer: { message: '42' } },
      finishReason: 'tool_calls',
    };
    await check(response, true, 'output.selection');
    await check(response, false, 'output.answer');
  });

  it('handles cycles and shared arrays reached through an ordinary field', async () => {
    const values = [{ name: 'policy', args: { message } }];
    const output: Record<string, unknown> = { functionCalls: values, answer: values };
    output.self = output;
    await check({ output }, true);
  });
});
