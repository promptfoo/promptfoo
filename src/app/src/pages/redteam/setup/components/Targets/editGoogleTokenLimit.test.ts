import { expect, it } from 'vitest';
import { resolveGoogleTokenLimit } from './editGoogleTokenLimit';

it.each([
  ['google:gemini-3.8-flash', undefined],
  ['vertex:gemini-3.8-flash', undefined],
  ['google:interactions:gemini-4-argon', 48],
  ['google:gemini-3.5-transcribe', 48],
  ['vertex:gemini-3.5-transcribe', undefined],
  ['google:gemini-robotics-er-2-preview', 48],
  ['vertex:meta/llama-4-scout-17b-16e-instruct-maas', 48],
  ['vertex:chat-bison', 24],
] as const)(
  'reads the effective cap on %s with a passthrough generation config',
  (id, expected) => {
    const config = {
      maxOutputTokens: 24,
      generationConfig: { maxOutputTokens: 48 },
      passthrough: { generationConfig: { temperature: 0.5 } },
    };
    expect(resolveGoogleTokenLimit(id, config)?.value).toBe(expected);
  },
);

it.each([
  [{ generationConfig: { maxOutputTokens: 48, max_output_tokens: 96 } }, 96],
  [{ generationConfig: { max_output_tokens: 96, maxOutputTokens: 48 } }, 48],
  [{ maxOutputTokens: 24, generationConfig: { maxOutputTokens: 48, max_output_tokens: 96 } }, 48],
  [
    {
      passthrough: {
        generationConfig: { maxOutputTokens: 48 },
        generation_config: { maxOutputTokens: 72, max_output_tokens: 96 },
      },
    },
    96,
  ],
] as const)('reads the cap normalized by Interactions from %j', (config, expected) => {
  expect(resolveGoogleTokenLimit('google:interactions:gemini-4-argon', config)?.value).toBe(
    expected,
  );
});
