import { expect, it, vi } from 'vitest';
import { fingerprintBedrockIdentity } from '../../../src/providers/bedrock/cacheIdentity';
import * as fips from '../../../src/util/fips';

it('separates short Bedrock profiles across identities and FIPS modes', () => {
  const mode = vi.spyOn(fips, 'isFipsEnabled').mockReturnValue(false);
  const standard = fingerprintBedrockIdentity('us');
  mode.mockReturnValue(true);
  const strict = fingerprintBedrockIdentity('us');
  expect(fingerprintBedrockIdentity('us')).toBe(strict);
  expect(fingerprintBedrockIdentity('uk')).not.toBe(strict);
  expect(strict).not.toBe(standard);
  mode.mockRestore();
});
