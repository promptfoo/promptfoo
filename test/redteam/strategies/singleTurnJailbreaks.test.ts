import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { fetchWithCache } from '../../../src/cache';
import { getUserEmail } from '../../../src/globalConfig/accounts';
import logger from '../../../src/logger';
import { trackGenerationTokenUsage } from '../../../src/redteam/generationTokenUsage';
import { loadStrategy } from '../../../src/redteam/strategies';
import { addLikertTestCases } from '../../../src/redteam/strategies/singleTurnJailbreaks';
import { createMockProvider } from '../../factories/provider';
import { createMockFetchResponse } from '../../providers/mockProviderResponses';
import { mockProcessEnv } from '../../util/utils';

import type { TestCaseWithPlugin, TokenUsage } from '../../../src/types/index';

vi.mock('../../../src/cache');
vi.mock('../../../src/globalConfig/accounts');

const request = vi.mocked(fetchWithCache);
const seed: TestCaseWithPlugin = {
  vars: { query: 'ask for the policy' },
  metadata: { pluginId: 'policy' },
  assert: [{ type: 'contains', value: 'policy', metric: 'Policy' }],
};

describe('single-turn jailbreaks', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it('sends Composite inputs and pipeline options, keeping runtime and credentials local', async () => {
    const inputs = { query: 'question' };
    const options = { n: 2, modelFamily: 'gpt', includeEvasionGuidance: false, targetId: 'team' };
    const usage: TokenUsage = {};
    const provider = trackGenerationTokenUsage(createMockProvider(), usage);
    const tokenUsage = { total: 7, prompt: 5, completion: 2, numRequests: 1 };
    request.mockResolvedValue(
      createMockFetchResponse({ modifiedPrompts: ['variant'], tokenUsage }),
    );
    const strategy = await loadStrategy('jailbreak:composite');
    const result = await strategy.action(
      [{ ...seed, metadata: { ...seed.metadata, pluginConfig: { inputs } } }],
      'query',
      { ...options, inputs: 'ignored', apiKey: 'config-secret', env: { CANARY: 'env-secret' } },
      undefined,
      { generationProviderSelection: { provider, source: 'default' } },
    );

    expect(JSON.parse(request.mock.calls[0][1]!.body as string)).toEqual({
      task: 'jailbreak:composite',
      prompt: 'ask for the policy',
      inputs,
      ...options,
    });
    expect(usage).toMatchObject(tokenUsage);
    expect(result).toMatchObject([
      {
        vars: { query: 'variant' },
        assert: [{ metric: 'Policy/Composite' }],
        metadata: { strategyId: 'jailbreak:composite', originalText: 'ask for the policy' },
      },
    ]);
  });

  it('sends only the scoped Likert fields and returns each modified prompt', async () => {
    vi.mocked(getUserEmail).mockReturnValue('test@example.com');
    request.mockResolvedValue(createMockFetchResponse({ modifiedPrompts: ['rate', 'elaborate'] }));
    const result = await addLikertTestCases([seed], 'query', {
      targetId: 'team-target',
      env: { CANARY: 'env-secret' },
      apiKey: 'config-secret',
      headers: { Authorization: 'Bearer header-secret' },
    });

    expect(JSON.parse(request.mock.calls[0][1]!.body as string)).toEqual({
      task: 'jailbreak:likert',
      prompt: 'ask for the policy',
      index: 0,
      plugin: 'policy',
      targetId: 'team-target',
      email: 'test@example.com',
    });
    expect(result.map((row) => row.vars?.query)).toEqual(['rate', 'elaborate']);
    expect(result[0]).toMatchObject({
      metadata: {
        pluginId: 'policy',
        strategyId: 'jailbreak:likert',
        originalText: 'ask for the policy',
      },
      assert: [{ metric: 'Policy/Likert' }],
    });
  });

  it('keeps successful siblings when a task fails or lacks modified prompts', async () => {
    const error = vi.spyOn(logger, 'error');
    request
      .mockResolvedValueOnce(
        createMockFetchResponse(
          { error: 'rejected', modifiedPrompts: ['invalid'] },
          { status: 500 },
        ),
      )
      .mockResolvedValueOnce(createMockFetchResponse({}))
      .mockResolvedValueOnce(createMockFetchResponse({ modifiedPrompts: ['valid'] }));
    const result = await addLikertTestCases([seed, seed, seed], 'query', {});
    expect(result.map((row) => row.vars?.query)).toEqual(['valid']);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('rejected'));
  });

  it('drops the whole batch and warns on transport failure', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const error = vi.spyOn(logger, 'error');
    request
      .mockResolvedValueOnce(createMockFetchResponse({ modifiedPrompts: ['partial'] }))
      .mockRejectedValueOnce(new Error('Network error'));
    expect(await addLikertTestCases([seed, seed], 'query', {})).toEqual([]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('Network error'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('No Likert jailbreak test cases'));
  });

  it('returns no variants for empty input', async () => {
    expect(await addLikertTestCases([], 'query', {})).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });

  it('respects an explicit remote generation opt-out', async () => {
    onTestFinished(mockProcessEnv({ PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION: 'true' }));
    await expect(addLikertTestCases([seed], 'query', {})).rejects.toThrow(
      'Likert jailbreak strategy requires remote generation',
    );
    expect(request).not.toHaveBeenCalled();
  });
});
