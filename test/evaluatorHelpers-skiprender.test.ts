import { describe, expect, it } from 'vitest';
import { renderPrompt } from '../src/evaluatorHelpers';

describe('renderPrompt with skipRenderVars', () => {
  it('should preserve deep filter chains through analysis and skipRenderVars', async () => {
    const payload = '{{ "x"' + ' | trim'.repeat(2000) + ' }}';
    const prompt = { raw: '{"text":"{{v}}"}', label: 'test' };

    const result = await renderPrompt(prompt, { v: payload }, {}, undefined, ['v']);

    expect(JSON.parse(result).text).toBe(payload);
  });
});
