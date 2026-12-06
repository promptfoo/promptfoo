import { expect, it } from 'vitest';
import { ZodError } from 'zod';
import { validateSeverity } from '../../src/types/codeScan';

it('accepts none with mixed case and surrounding whitespace', () => {
  expect(validateSeverity('\tNoNe\n')).toBe('none');
});

it.each(['', 'critic', 'highh'])('rejects incomplete or extended severity %j', (value) => {
  expect(() => validateSeverity(value)).toThrow(ZodError);
});
