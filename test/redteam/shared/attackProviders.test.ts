import { describe, expect, it } from 'vitest';
import {
  getAttackProviderFullId,
  isAttackProvider,
} from '../../../src/redteam/shared/attackProviders';

describe('providers that support per-turn layers', () => {
  it.each([
    ['jailbreak', 'iterative'],
    ['jailbreak:meta', 'iterative:meta'],
    ['jailbreak:tree', 'iterative:tree'],
    ['jailbreak:hydra', 'hydra'],
    ['jailbreak:goblin', 'goblin'],
    ['custom:my-custom', 'custom'],
    ['crescendo', 'crescendo'],
    ['goat', 'goat'],
    ['odcv', 'odcv'],
  ])('resolves %s and its provider forms to %s', (strategy, provider) => {
    const fullId = 'promptfoo:redteam:' + provider;
    for (const id of [strategy, provider, fullId]) {
      expect(isAttackProvider(id), id).toBe(true);
      expect(getAttackProviderFullId(id), id).toBe(fullId);
    }
  });

  it('excludes ordinary transforms and unsupported attack strategies', () => {
    for (const id of [
      'base64',
      'rot13',
      'hex',
      'audio',
      'image',
      'mischievous-user',
      'basic',
      'default',
      'unknown',
    ]) {
      expect(isAttackProvider(id), id).toBe(false);
    }
  });
});
