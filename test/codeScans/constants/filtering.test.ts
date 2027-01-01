import { minimatch } from 'minimatch';
import { expect, it } from 'vitest';
import { isInDenylist } from '../../../src/codeScan/constants/filtering';

it('keeps code scan exclusions case-sensitive after another caller caches the same glob', () => {
  // Run first in an isolated test file so an earlier denylist check cannot warm the cache.
  const options = JSON.parse('{"dot":false,"__proto__":{"nocase":true}}');
  minimatch('file.DLL', '**/*.dll', options);

  expect(isInDenylist('file.DLL')).toBe(false);
  expect(isInDenylist('file.dll')).toBe(true);
});
