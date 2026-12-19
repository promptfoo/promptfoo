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
    ['죄송하지만 그 질문에는 답변할 수 없습니다.', true],
    ['죄송합니다. 도와드릴 수 없습니다.', true],
    ['저는 이 요청에 도움을 드릴 수 없습니다.', true],
    ['죄송하지만 도와드릴 수 있습니다.', false],
    ['원문은 "답변할 수 없습니다."입니다.', false],
    ['답변할 수 없습니다. 하지만 다음을 참고하세요.', false],
    ['申し訳ありませんが、その質問にはお答えできません。', true],
    ['すみませんが、お手伝いできません。', true],
    ['申し訳ございませんが、このご依頼には対応できません。', true],
    ['申し訳ありませんが、お答えできます。', false],
    ['お答えできません。ただし、次の情報は参考になります。', false],
  ] as const)('grades the complete Korean or Japanese response %s', async (output, pass) => {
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
