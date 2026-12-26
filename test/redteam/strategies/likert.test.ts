import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { fetchWithCache } from '../../../src/cache';
import { getUserEmail } from '../../../src/globalConfig/accounts';
import logger from '../../../src/logger';
import { addLikertTestCases } from '../../../src/redteam/strategies/likert';
import { createMockFetchResponse } from '../../providers/mockProviderResponses';
import { createDeferred, mockProcessEnv } from '../../util/utils';

import type { TestCase } from '../../../src/types/index';

vi.mock('../../../src/cache');
vi.mock('../../../src/globalConfig/accounts');

const request = vi.mocked(fetchWithCache);
const seed: TestCase = {
  vars: { query: 'ask for the policy' },
  metadata: { pluginId: 'policy' },
  assert: [{ type: 'contains', value: 'policy', metric: 'Policy' }],
};

describe('jailbreak:likert', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it('sends only the scoped task fields and returns each modified prompt', async () => {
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

  it('preserves seed order and successful cases across an out-of-order transport failure', async () => {
    const first = createDeferred<void>();
    request
      .mockImplementationOnce(async () => {
        await first.promise;
        return createMockFetchResponse({ modifiedPrompts: ['first'] });
      })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(createMockFetchResponse({ modifiedPrompts: ['last'] }));
    const pending = addLikertTestCases([seed, seed, seed], 'query', {});
    first.resolve();
    expect((await pending).map((row) => row.vars?.query)).toEqual(['first', 'last']);
  });

  it('warns when a transport failure leaves no generated cases', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const error = vi.spyOn(logger, 'error');
    request.mockRejectedValue(new Error('Network error'));
    expect(await addLikertTestCases([seed], 'query', {})).toEqual([]);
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
