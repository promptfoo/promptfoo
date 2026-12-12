import { expect, it } from 'vitest';
import { maybeFilePath } from '../../src/prompts/utils';

it('should limit case-insensitive inference to dispatcher-supported executable formats', () => {
  expect(maybeFilePath('İ.py:create_prompt')).toBe(true);
  expect(maybeFilePath('script.CJS:functionName')).toBe(true);
  expect(maybeFilePath('Return a .JSON')).toBe(false);
  expect(maybeFilePath('Return a .YAML')).toBe(false);
});
