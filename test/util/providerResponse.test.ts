import { describe, expect, it } from 'vitest';
import { getActualPrompt, getActualPromptWithFallback } from '../../src/util/providerResponse';

import type { ProviderResponse } from '../../src/types/providers';

describe('getActualPrompt', () => {
  const metadata = { redteamFinalPrompt: 'legacy' };

  it('prefers the reported prompt and reads legacy metadata for older responses', () => {
    expect(getActualPrompt({ prompt: 'reported', metadata })).toBe('reported');
    expect(getActualPrompt({ metadata })).toBe('legacy');
  });

  it('treats an explicitly empty prompt as absent even with legacy metadata', () => {
    expect(getActualPrompt({ prompt: '', metadata })).toBeUndefined();
    expect(getActualPrompt({ prompt: [], metadata })).toBeUndefined();
  });

  it('returns undefined when the response or its prompt is missing', () => {
    expect(getActualPrompt(undefined)).toBeUndefined();
    expect(getActualPrompt({ output: 'answer' })).toBeUndefined();
  });

  it('serializes the full conversation compactly and supports indented display', () => {
    const response: ProviderResponse = {
      prompt: [
        { role: 'system', content: 'Be brief' },
        { role: 'user', content: 'Hello' },
      ],
      metadata,
    };
    expect(getActualPrompt(response)).toBe(
      '[{"role":"system","content":"Be brief"},{"role":"user","content":"Hello"}]',
    );
    const display = getActualPrompt(response, { formatted: true });
    expect(display).toContain('\n  ');
    expect(JSON.parse(display!)).toEqual(response.prompt);
  });
});

it('uses the rendered prompt when there is no provider response', () => {
  expect(getActualPromptWithFallback(undefined, 'original')).toBe('original');
});
