import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import logger from '../../src/logger';
import { getGradingProvider } from '../../src/matchers/providers';
import * as providers from '../../src/providers/index';
import { createMockProvider } from '../factories/provider';

describe('implicit grader warnings', () => {
  const originalConfig = cliState.config;
  const mockProvider = createMockProvider();

  beforeEach(() => {
    vi.spyOn(providers, 'loadApiProvider');
    vi.spyOn(logger, 'warn');
  });

  afterEach(() => {
    cliState.config = originalConfig;
    vi.restoreAllMocks();
  });

  it('should warn when defaultTest.provider implicitly selects the same grading provider', async () => {
    const targetProvider = createMockProvider({ id: 'openai:gpt-4.1' });

    cliState.config = {
      defaultTest: {
        provider: 'openai:gpt-4.1',
      },
    };

    vi.mocked(providers.loadApiProvider).mockResolvedValue(targetProvider);

    const result = await getGradingProvider('text', undefined, null);

    expect(result).toBe(targetProvider);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('defaultTest.provider is being used as the grader'),
    );
  });

  it('does not warn for a chat fallback considered for embedding grading', async () => {
    cliState.config = { defaultTest: { provider: 'echo' } };
    vi.mocked(providers.loadApiProvider).mockResolvedValue(mockProvider);

    await getGradingProvider('embedding', undefined, null);

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('omits the provider identifier from the implicit-grader warning', async () => {
    const id = 'https://fixture-user:fixture-password@example.test/judge?api_key=fixture-secret';
    cliState.config = { defaultTest: { provider: id } };
    vi.mocked(providers.loadApiProvider).mockResolvedValue(createMockProvider({ id }));

    await getGradingProvider('text', undefined, null);

    const logged = JSON.stringify(vi.mocked(logger.warn).mock.calls);
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logged).not.toContain('example.test/judge');
    expect(logged).not.toContain('fixture-user');
    expect(logged).not.toContain('fixture-password');
    expect(logged).not.toContain('fixture-secret');
  });

  it('warns once per implicit grader within a configuration', async () => {
    cliState.config = { defaultTest: { provider: 'echo' } };
    vi.mocked(providers.loadApiProvider).mockResolvedValue(mockProvider);

    await getGradingProvider('text', undefined, null);
    await getGradingProvider('text', undefined, null);

    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('warns again in a separate evaluation scope using the same configuration', async () => {
    cliState.config = { defaultTest: { provider: 'echo' } };
    vi.mocked(providers.loadApiProvider).mockResolvedValue(mockProvider);

    for (let run = 0; run < 2; run++) {
      await cliState.withEnv(undefined, async () => {
        await getGradingProvider('text', undefined, null);
        await getGradingProvider('text', undefined, null);
      });
    }

    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it('stays silent when only the grader slot supplies a provider', async () => {
    cliState.config = { defaultTest: { options: { provider: { text: 'echo' } } } };
    vi.mocked(providers.loadApiProvider).mockResolvedValue(mockProvider);
    expect(await getGradingProvider('text', undefined, null)).toBe(mockProvider);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('should not warn when an explicit provider selects the grader', async () => {
    const graderProvider = createMockProvider({ id: 'openai:gpt-5.6' });

    cliState.config = {
      defaultTest: {
        provider: 'openai:gpt-4.1',
      },
    };

    vi.mocked(providers.loadApiProvider).mockResolvedValue(graderProvider);

    const result = await getGradingProvider('text', 'openai:gpt-5.6', null);

    expect(result).toBe(graderProvider);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
