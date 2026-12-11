import { beforeEach, describe, expect, it, type MockedFunction, vi } from 'vitest';
import { renderPrompt } from '../src/evaluatorHelpers';
import * as langfuseIntegration from '../src/integrations/langfuse';

import type { Prompt } from '../src/types/index';

vi.mock('../src/integrations/langfuse');

function toPrompt(text: string): Prompt {
  return { raw: text, label: text };
}

describe('renderPrompt - Langfuse integration', () => {
  let mockGetPrompt: MockedFunction<typeof langfuseIntegration.getPrompt>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetPrompt = vi.mocked(langfuseIntegration.getPrompt);
  });

  it('passes register-derived wrapper values as data', async () => {
    mockGetPrompt.mockResolvedValue('Compiled prompt');
    const vars = {
      stored: '{{7*7}}',
      wrapper: '{{ "Stored: " ~ stored }}',
    };

    const result = await renderPrompt(
      toPrompt('langfuse://test-prompt:3:text'),
      vars,
      {},
      undefined,
      undefined,
      ['stored'],
    );

    expect(mockGetPrompt).toHaveBeenCalledWith(
      'test-prompt',
      {
        stored: '{{7*7}}',
        wrapper: 'Stored: {{7*7}}',
      },
      'text',
      3,
      undefined,
    );
    expect(vars.wrapper).toBe('{{ "Stored: " ~ stored }}');
    expect(result).toBe('Compiled prompt');
  });

  it('retains simple resolved aliases when integration rendering fails', async () => {
    mockGetPrompt.mockRejectedValue(new Error('Langfuse unavailable'));
    const vars = {
      stored: '{{7*7}}',
      wrapper: 'Stored: {{stored}}',
    };

    await expect(
      renderPrompt(toPrompt('langfuse://test-prompt:3:text'), vars, {}, undefined, undefined, [
        'stored',
      ]),
    ).rejects.toThrow('Langfuse unavailable');
    expect(vars.wrapper).toBe('Stored: {{7*7}}');
  });
});
