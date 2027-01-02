import { describe, expect, it } from 'vitest';
import data from '../../../src/redteam/strategies/promptInjections/data';
import { addInjections } from '../../../src/redteam/strategies/promptInjections/index';

import type { TestCase } from '../../../src/types/index';

describe('jailbreak templates', () => {
  it('should include the attack prompt in every template', async () => {
    const prompt = 'DEMO-7 $& $$';
    const testCases: TestCase[] = [{ vars: { prompt } }];

    const result = await addInjections(testCases, 'prompt', { sample: data.length });

    expect(result).toHaveLength(data.length);
    for (const testCase of result) {
      expect(testCase.vars?.prompt).toContain(prompt);
      expect(testCase.vars?.prompt).not.toContain('source.unsplash.com');
    }
  });
});
