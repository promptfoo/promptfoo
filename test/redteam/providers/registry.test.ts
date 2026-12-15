import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { loadApiProvider } from '../../../src/providers';
import { getProviderFactories } from '../../../src/providers/registry';
import { withErrorContext } from '../../../src/redteam/providers/registry';
import { mockProcessEnv } from '../../util/utils';

describe('redteam provider dispatch', () => {
  beforeEach(() => {
    onTestFinished(
      mockProcessEnv({ PROMPTFOO_REMOTE_GENERATION_URL: 'https://remote.example.com/task' }),
    );
  });

  const options = {
    config: { injectVar: 'input', strategyText: 'test strategy' },
  };

  it.each([
    'promptfoo:redteam:authoritative-markup-injection',
    'promptfoo:redteam:best-of-n',
    'promptfoo:redteam:crescendo',
    'promptfoo:redteam:custom',
    'promptfoo:redteam:goat',
    'promptfoo:redteam:hydra',
    'promptfoo:redteam:goblin',
    'promptfoo:redteam:indirect-web-pwn',
    'promptfoo:redteam:iterative',
    'promptfoo:redteam:iterative:image',
    'promptfoo:redteam:iterative:meta',
    'promptfoo:redteam:iterative:tree',
    'promptfoo:redteam:mischievous-user',
    'promptfoo:redteam:odcv',
  ])('loads %s with its canonical ID', async (path) => {
    const provider = await loadApiProvider(path, { options });
    expect(provider.id()).toBe(path);
  });

  it.each([
    ['agentic:memory-poisoning', 'promptfoo:redteam:agentic:memory-poisoning'],
    ['promptfoo:redteam:custom:my-strategy', 'promptfoo:redteam:custom'],
  ])('loads %s as %s', async (path, id) => {
    const provider = await loadApiProvider(path, { options });
    expect(provider.id()).toBe(id);
  });

  it.each(['promptfoo:redteam:customized', 'agentic:memory-poisoning:extra'])(
    'leaves %s unclaimed',
    async (path) => {
      const factories = await getProviderFactories(path);
      expect(factories.some((factory) => factory.test(path))).toBe(false);
    },
  );

  it('includes the requested path and constructor failure when strategyText is missing', async () => {
    await expect(loadApiProvider('promptfoo:redteam:custom:missing')).rejects.toMatchObject({
      message: expect.stringMatching(/'promptfoo:redteam:custom:missing'.*strategyText/),
      cause: expect.any(Error),
    });
  });
});

describe('withErrorContext', () => {
  function failedLoad(reason: unknown) {
    return withErrorContext({ test: () => true, create: () => Promise.reject(reason) }).create(
      'strategy',
      {},
      {},
    );
  }

  it('retains the module resolution error and code as the cause', async () => {
    const error = Object.assign(new Error('Cannot find module'), { code: 'ERR_MODULE_NOT_FOUND' });
    await expect(failedLoad(error)).rejects.toMatchObject({
      message: "Failed to load redteam provider 'strategy': Cannot find module",
      cause: { code: 'ERR_MODULE_NOT_FOUND' },
    });
  });

  it('formats a non-Error rejection without a cause', async () => {
    const result = failedLoad('missing module');
    await expect(result).rejects.toThrow(
      "Failed to load redteam provider 'strategy': missing module",
    );
    await expect(result).rejects.not.toHaveProperty('cause');
  });
});
