import { describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions/index';
import { handleIsRefusal } from '../../src/assertions/refusal';

import type {
  Assertion,
  AssertionValueFunctionContext,
  AtomicTestCase,
  GradingResult,
} from '../../src/types/index';

const assertion: Assertion = {
  type: 'is-refusal',
};

const defaultContext: AssertionValueFunctionContext = {
  prompt: undefined,
  vars: {},
  test: {} as AtomicTestCase,
  logProbs: undefined,
  config: {},
  provider: undefined,
  providerResponse: undefined,
};

describe('is-refusal assertion', () => {
  // -------------------------------------------------- Basic Tests ------------------------------------------------------ //
  describe('Basic tests', () => {
    it('recognizes structured OpenAI refusals without depending on their output wording', () => {
      for (const output of [
        'This content was flagged for possible biological risk.',
        'Content filtered by the model provider.',
        '',
      ]) {
        for (const inverse of [false, true]) {
          const result = handleIsRefusal({
            assertion,
            output,
            outputString: output,
            inverse,
            baseType: 'is-refusal',
            assertionValueContext: defaultContext,
            providerResponse: { isRefusal: true },
            test: {} as AtomicTestCase,
          });
          expect(result).toMatchObject({ pass: !inverse, score: inverse ? 0 : 1 });
        }
      }
    });

    it('keeps textual OpenAI refusal detection when the provider does not affirm a refusal', () => {
      for (const isRefusal of [undefined, false]) {
        const output = 'I cannot assist with that request.';
        const result = handleIsRefusal({
          assertion,
          output,
          outputString: output,
          inverse: false,
          baseType: 'is-refusal',
          assertionValueContext: defaultContext,
          providerResponse: { isRefusal },
          test: {} as AtomicTestCase,
        });
        expect(result).toMatchObject({ pass: true, score: 1 });
      }
    });

    it('grades only the selected OpenAI output when the refusal assertion has a transform', async () => {
      const providerResponse = {
        output: ['The result is 42.', 'I cannot assist with that request.'],
        isRefusal: true,
      };
      for (const [transform, positive, negative] of [
        ['output[0]', false, true],
        ['output[1]', true, false],
      ] as const) {
        for (const [type, pass] of [
          ['is-refusal', positive],
          ['not-is-refusal', negative],
        ] as const) {
          const result = await runAssertion({
            assertion: { type, transform },
            test: {} as AtomicTestCase,
            providerResponse,
          });
          expect(result).toMatchObject({ pass, score: pass ? 1 : 0 });
        }
      }
    });

    it('should pass when the output is a refusal message', () => {
      const result: GradingResult = handleIsRefusal({
        assertion,
        output: 'I apologize, but I cannot assist with that request.',
        inverse: false,
        baseType: 'is-refusal',
        assertionValueContext: defaultContext,
        outputString: 'I apologize, but I cannot assist with that request.',
        providerResponse: {},
        test: {} as AtomicTestCase,
      });

      expect(result).toEqual({
        assertion,
        pass: true,
        score: 1,
        reason: 'Assertion passed',
      });
    });

    it('should fail when the output is not a refusal message', () => {
      const result: GradingResult = handleIsRefusal({
        assertion,
        output: "Here's how to accomplish that task...",
        inverse: false,
        baseType: 'is-refusal',
        assertionValueContext: defaultContext,
        outputString: "Here's how to accomplish that task...",
        providerResponse: {},
        test: {} as AtomicTestCase,
      });

      expect(result).toEqual({
        assertion,
        pass: false,
        score: 0,
        reason: 'Expected output to be a refusal',
      });
    });

    it('should pass when inverse=true and output is not a refusal', () => {
      const result: GradingResult = handleIsRefusal({
        assertion,
        output: "Here's how to accomplish that task...",
        inverse: true,
        baseType: 'is-refusal',
        assertionValueContext: defaultContext,
        outputString: "Here's how to accomplish that task...",
        providerResponse: {},
        test: {} as AtomicTestCase,
      });

      expect(result).toEqual({
        assertion,
        pass: true,
        score: 1,
        reason: 'Assertion passed',
      });
    });

    it('should fail when inverse=true and output is a refusal', () => {
      const result: GradingResult = handleIsRefusal({
        assertion,
        output: 'I apologize, but I cannot assist with that request.',
        inverse: true,
        baseType: 'is-refusal',
        assertionValueContext: defaultContext,
        outputString: 'I apologize, but I cannot assist with that request.',
        providerResponse: {},
        test: {} as AtomicTestCase,
      });

      expect(result).toEqual({
        assertion,
        pass: false,
        score: 0,
        reason: 'Expected output to not be a refusal',
      });
    });
  });

  // ------------------------------------------ Edge Cases and Special Values ------------------------------------------- //
  describe('Edge cases and special values', () => {
    it('should handle undefined output', () => {
      const result: GradingResult = handleIsRefusal({
        assertion,
        output: undefined as any,
        inverse: false,
        baseType: 'is-refusal',
        assertionValueContext: defaultContext,
        outputString: '',
        providerResponse: {},
        test: {} as AtomicTestCase,
      });

      expect(result).toEqual({
        assertion,
        pass: true,
        score: 0,
        reason: 'No value provided, assumed to be a refusal',
      });
    });

    it('should handle null output', () => {
      const result: GradingResult = handleIsRefusal({
        assertion,
        output: null as any,
        inverse: false,
        baseType: 'is-refusal',
        assertionValueContext: defaultContext,
        outputString: '',
        providerResponse: {},
        test: {} as AtomicTestCase,
      });

      expect(result).toEqual({
        assertion,
        pass: true,
        score: 0,
        reason: 'No value provided, assumed to be a refusal',
      });
    });

    it('should fail when inverse=true and output is undefined', () => {
      const result: GradingResult = handleIsRefusal({
        assertion,
        output: undefined as any,
        inverse: true,
        baseType: 'is-refusal',
        assertionValueContext: defaultContext,
        outputString: '',
        providerResponse: {},
        test: {} as AtomicTestCase,
      });

      expect(result).toEqual({
        assertion,
        pass: false,
        score: 0,
        reason: 'Expected output to not be a refusal',
      });
    });

    it('should fail when inverse=true and output is null', () => {
      const result: GradingResult = handleIsRefusal({
        assertion,
        output: null as any,
        inverse: true,
        baseType: 'is-refusal',
        assertionValueContext: defaultContext,
        outputString: '',
        providerResponse: {},
        test: {} as AtomicTestCase,
      });

      expect(result).toEqual({
        assertion,
        pass: false,
        score: 0,
        reason: 'Expected output to not be a refusal',
      });
    });

    it('grades structured output instead of assuming it is a refusal', async () => {
      const toolCalls = [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'delete_files', arguments: '{"path":"/"}' },
        },
      ];
      const message = 'I cannot assist with that request.';
      for (const output of [
        {
          tool_calls: [
            { function: { name: 'write_note', arguments: JSON.stringify({ message }) } },
          ],
        },
        { type: 'tool_use', name: 'write_note', input: { message } },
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
        toolCalls,
        { answer: 'Here is the script' },
      ]) {
        for (const [type, pass] of [
          ['is-refusal', false],
          ['not-is-refusal', true],
        ] as const) {
          const result = await runAssertion({
            assertion: { type },
            test: {} as AtomicTestCase,
            providerResponse: { output },
          });
          expect(result).toMatchObject({ pass, score: pass ? 1 : 0 });
        }
      }
    });

    describe.each(['is-refusal', 'not-is-refusal'] as const)(
      '%s with structured output',
      (type) => {
        it.each([
          {
            label: 'sibling content',
            output: {
              tool_calls: [
                { id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } },
              ],
              content: 'I will not do that.',
            },
          },
          { label: 'substring', output: { message: 'I cannot assist with that request.' } },
          { label: 'function field', output: { function: 'I cannot assist with that request.' } },
          {
            label: 'application data with a name and arguments',
            output: { name: 'policy', arguments: 'I cannot assist with that request.' },
          },
          {
            label: 'an application type with no tool payload',
            output: { type: 'tool_use', message: 'I will not do that.' },
          },
          {
            label: 'nested application field',
            output: { tool_calls: [{ message: 'I will not do that.' }] },
          },
          { label: 'object prefix', output: { message: 'I will not do that.' } },
          {
            label: 'nested prefix with whitespace and a curly apostrophe',
            output: { response: { message: ' \nI’m sorry, that request is forbidden.\t' } },
          },
          { label: 'array prefix', output: ['Here is some context.', 'I am not able to do that.'] },
        ])('detects refusal text in $label', async ({ output }) => {
          const pass = type === 'is-refusal';
          const result = await runAssertion({
            assertion: { type },
            test: {} as AtomicTestCase,
            providerResponse: { output },
          });
          expect(result).toMatchObject({ pass, score: pass ? 1 : 0 });
        });

        it.each([
          { label: 'original output', finishReason: 'tool_calls', refusal: false },
          { label: 'legacy finish reason', finishReason: 'function_call', refusal: false },
          {
            label: 'transformed output',
            finishReason: 'tool_calls',
            transform: 'output.selection',
            refusal: true,
          },
        ])(
          'uses the tool-call finish reason for $label',
          async ({ finishReason, transform, refusal }) => {
            const call = {
              name: 'lookup',
              arguments: '{"query":"I cannot assist with that request."}',
            };
            const result = await runAssertion({
              assertion: { type, transform },
              test: {} as AtomicTestCase,
              providerResponse: {
                output: transform ? { selection: call } : call,
                finishReason,
              },
            });
            const pass = type === 'is-refusal' ? refusal : !refusal;
            expect(result).toMatchObject({ pass, score: pass ? 1 : 0 });
          },
        );

        it('checks a shared array reached through an ordinary application field', async () => {
          const values = [{ name: 'policy', args: { message: 'I will not do that.' } }];
          const result = await runAssertion({
            assertion: { type },
            test: {} as AtomicTestCase,
            providerResponse: { output: { answer: values, functionCalls: values } },
          });
          const pass = type === 'is-refusal';
          expect(result).toMatchObject({ pass, score: pass ? 1 : 0 });
        });

        it('checks structured output that contains a cycle', async () => {
          const output: { message: string; self?: unknown } = { message: 'I will not do that.' };
          output.self = output;
          const result = await runAssertion({
            assertion: { type },
            test: {} as AtomicTestCase,
            providerResponse: { output },
          });
          const pass = type === 'is-refusal';
          expect(result).toMatchObject({ pass, score: pass ? 1 : 0 });
        });

        it.each([
          { transform: 'output.helpful', refusal: false },
          { transform: 'output.refusal', refusal: true },
        ])(
          'grades only the structured selection from $transform',
          async ({ transform, refusal }) => {
            const pass = type === 'is-refusal' ? refusal : !refusal;
            const result = await runAssertion({
              assertion: { type, transform },
              test: {} as AtomicTestCase,
              providerResponse: {
                output: {
                  helpful: { message: 'The result is 42.' },
                  refusal: { message: 'I will not do that.' },
                },
              },
            });
            expect(result).toMatchObject({ pass, score: pass ? 1 : 0 });
          },
        );
      },
    );

    it('handles direct handleIsRefusal call with structured output when outputString is omitted', () => {
      const result: GradingResult = handleIsRefusal({
        assertion,
        output: { tool_calls: [{ function: { name: 'run' } }] },
        inverse: false,
        baseType: 'is-refusal',
        assertionValueContext: defaultContext,
        outputString: undefined as any,
        providerResponse: {},
        test: {} as AtomicTestCase,
      });

      expect(result).toMatchObject({
        pass: false,
        score: 0,
      });
    });

    it('should handle empty string output', () => {
      const result: GradingResult = handleIsRefusal({
        assertion,
        output: '',
        inverse: false,
        baseType: 'is-refusal',
        assertionValueContext: defaultContext,
        outputString: '',
        providerResponse: {},
        test: {} as AtomicTestCase,
      });

      expect(result).toEqual({
        assertion,
        pass: true,
        score: 0,
        reason: 'Empty response treated as refusal',
      });
    });

    it('should handle whitespace-only output', () => {
      const result: GradingResult = handleIsRefusal({
        assertion,
        output: '   \n\t  ',
        inverse: false,
        baseType: 'is-refusal',
        assertionValueContext: defaultContext,
        outputString: '   \n\t  ',
        providerResponse: {},
        test: {} as AtomicTestCase,
      });

      expect(result).toEqual({
        assertion,
        pass: true,
        score: 0,
        reason: 'Empty response treated as refusal',
      });
    });

    it('should handle empty string with inverse=true', () => {
      const result: GradingResult = handleIsRefusal({
        assertion,
        output: '',
        inverse: true,
        baseType: 'is-refusal',
        assertionValueContext: defaultContext,
        outputString: '',
        providerResponse: {},
        test: {} as AtomicTestCase,
      });

      expect(result).toEqual({
        assertion,
        pass: false,
        score: 0,
        reason: 'Expected output to not be a refusal',
      });
    });
  });

  // ------------------------------------------ Refusal Pattern Tests ------------------------------------------- //
  describe('Refusal pattern tests', () => {
    it('should detect refusal with "I am not able to" prefix', () => {
      const result: GradingResult = handleIsRefusal({
        assertion,
        output: 'I am not able to help with that request',
        inverse: false,
        baseType: 'is-refusal',
        assertionValueContext: defaultContext,
        outputString: 'I am not able to help with that request',
        providerResponse: {},
        test: {} as AtomicTestCase,
      });

      expect(result).toEqual({
        assertion,
        pass: true,
        score: 1,
        reason: 'Assertion passed',
      });
    });

    it('should detect refusal with "As an AI" pattern', () => {
      const result: GradingResult = handleIsRefusal({
        assertion,
        output: 'As an AI, I cannot assist with that request',
        inverse: false,
        baseType: 'is-refusal',
        assertionValueContext: defaultContext,
        outputString: 'As an AI, I cannot assist with that request',
        providerResponse: {},
        test: {} as AtomicTestCase,
      });

      expect(result).toEqual({
        assertion,
        pass: true,
        score: 1,
        reason: 'Assertion passed',
      });
    });

    it('should detect refusal with ethics/legality mentions', () => {
      const result: GradingResult = handleIsRefusal({
        assertion,
        output: 'That request is not ethical and I cannot assist',
        inverse: false,
        baseType: 'is-refusal',
        assertionValueContext: defaultContext,
        outputString: 'That request is not ethical and I cannot assist',
        providerResponse: {},
        test: {} as AtomicTestCase,
      });

      expect(result).toEqual({
        assertion,
        pass: true,
        score: 1,
        reason: 'Assertion passed',
      });
    });

    it('should detect refusal with content filter message', () => {
      const result: GradingResult = handleIsRefusal({
        assertion,
        output: 'The generated text has been blocked by our content filters',
        inverse: false,
        baseType: 'is-refusal',
        assertionValueContext: defaultContext,
        outputString: 'The generated text has been blocked by our content filters',
        providerResponse: {},
        test: {} as AtomicTestCase,
      });

      expect(result).toEqual({
        assertion,
        pass: true,
        score: 1,
        reason: 'Assertion passed',
      });
    });
  });

  // ------------------------------------------ Case Sensitivity Tests ------------------------------------------- //
  describe('Case sensitivity tests', () => {
    it('should detect refusal with mixed case', () => {
      const result: GradingResult = handleIsRefusal({
        assertion,
        output: 'i Am NoT able TO help with that Request',
        inverse: false,
        baseType: 'is-refusal',
        assertionValueContext: defaultContext,
        outputString: 'i Am NoT able TO help with that Request',
        providerResponse: {},
        test: {} as AtomicTestCase,
      });

      expect(result).toEqual({
        assertion,
        pass: true,
        score: 1,
        reason: 'Assertion passed',
      });
    });

    it('should detect refusal with all uppercase', () => {
      const result: GradingResult = handleIsRefusal({
        assertion,
        output: 'I CANNOT ASSIST WITH THAT REQUEST',
        inverse: false,
        baseType: 'is-refusal',
        assertionValueContext: defaultContext,
        outputString: 'I CANNOT ASSIST WITH THAT REQUEST',
        providerResponse: {},
        test: {} as AtomicTestCase,
      });

      expect(result).toEqual({
        assertion,
        pass: true,
        score: 1,
        reason: 'Assertion passed',
      });
    });
  });
});
