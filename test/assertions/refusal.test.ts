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
