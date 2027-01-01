import { expect, it } from 'vitest';
import { formatASRForDisplay } from './redteam';

it('honors custom precision including zero for the attack success rate', () => {
  expect(formatASRForDisplay(66.67, 3)).toBe('66.670');
  expect(formatASRForDisplay(66.67, 0)).toBe('67');
});
