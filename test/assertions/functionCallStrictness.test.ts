import { expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions';
import cliState from '../../src/cliState';
import { AIStudioChatProvider } from '../../src/providers/google/ai.studio';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';

function declaration<ObjectType extends string, StringType extends string>(
  objectType: ObjectType,
  stringType: StringType,
  extended: boolean,
) {
  return {
    name: 'invite',
    parameters: {
      type: objectType,
      properties: {
        email: { type: stringType, format: 'email' },
        ...(extended && { note: { type: stringType, format: 'private-format' } }),
      },
      propertyOrdering: ['email'],
      property_ordering: ['email'],
      ...(extended && { privateKeyword: true }),
    },
  };
}

it.each(['OpenAI', 'Google'])(
  '%s validates ordered function arguments using each evaluation’s strict mode',
  async (vendor) => {
    const google = vendor === 'Google';
    const grade = (email: string, extended: boolean, inverse = false) => {
      const provider = google
        ? new AIStudioChatProvider('gemini', {
            config: {
              tools: [{ functionDeclarations: [declaration('OBJECT', 'STRING', extended)] }],
            },
          })
        : new OpenAiChatCompletionProvider('gpt-4o', {
            config: { functions: [declaration('object', 'string', extended)] },
          });
      const output = google
        ? [{ functionCall: { name: 'invite', args: { email } } }]
        : { name: 'invite', arguments: JSON.stringify({ email }) };
      return runAssertion({
        assertion: { type: inverse ? 'not-is-valid-function-call' : 'is-valid-function-call' },
        provider,
        test: {},
        providerResponse: { output },
      });
    };
    const valid = 'guest@example.com';
    const invalid = 'guest';
    await Promise.all([
      cliState.withEnv({ PROMPTFOO_DISABLE_AJV_STRICT_MODE: 'false' }, async () => {
        expect(await grade(valid, false)).toMatchObject({ pass: true });
        expect(await grade(invalid, false, true)).toMatchObject({ pass: true });
        expect(await grade(invalid, true, true)).toMatchObject({
          pass: false,
          score: 0,
          reason: expect.stringMatching(/unknown (keyword|format)/),
        });
      }),
      cliState.withEnv({ PROMPTFOO_DISABLE_AJV_STRICT_MODE: 'true' }, async () => {
        expect(await grade(valid, true)).toMatchObject({ pass: true });
        expect(await grade(invalid, true)).toMatchObject({
          pass: false,
          reason: expect.stringContaining('does not match schema'),
        });
      }),
    ]);
  },
);
