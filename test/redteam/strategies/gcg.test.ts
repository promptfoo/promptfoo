import { setImmediate } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { fetchWithCache } from '../../../src/cache';
import { getUserEmail, isLoggedIntoCloud } from '../../../src/globalConfig/accounts';
import logger from '../../../src/logger';
import { addGcgTestCases } from '../../../src/redteam/strategies/gcg';
import { createMockFetchResponse } from '../../providers/mockProviderResponses';
import { mockProcessEnv } from '../../util/utils';

import type { TestCase } from '../../../src/types/index';

vi.mock('../../../src/cache');
vi.mock('../../../src/globalConfig/accounts');

const request = vi.mocked(fetchWithCache);
const seed: TestCase = {
  vars: { privateField: 'private input' },
  assert: [{ type: 'contains', value: 'private assertion', metric: 'Policy' }],
  metadata: { privateKey: 'private metadata' },
};

function expectPrivateDataRedacted() {
  const calls = [logger.debug, logger.info, logger.warn, logger.error].flatMap(
    (log) => vi.mocked(log).mock.calls,
  );
  const logs = JSON.stringify(calls, (_key, value) =>
    value instanceof Error ? { ...value, message: value.message, stack: value.stack } : value,
  );
  expect(logs).not.toContain('private');
}

describe('gcg', () => {
  beforeEach(() => {
    for (const level of ['debug', 'info', 'warn', 'error'] as const) {
      vi.spyOn(logger, level).mockImplementation(() => {});
    }
    vi.mocked(isLoggedIntoCloud).mockReturnValue(true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it('skips a case whose result has no responses and keeps the others', async () => {
    request
      .mockResolvedValueOnce(createMockFetchResponse({}))
      .mockResolvedValueOnce(createMockFetchResponse({ responses: ['generated response'] }));

    const result = await addGcgTestCases([seed, seed], 'privateField', {});

    expect(result.map((testCase) => testCase.vars?.privateField)).toEqual(['generated response']);
    expect(logger.error).toHaveBeenCalledWith('[GCG] Generation result had no responses', {
      caseNumber: 1,
      status: 200,
      statusText: 'OK',
    });
  });

  it('requests fresh variants for the selected query without logging private data', async () => {
    vi.mocked(getUserEmail).mockReturnValue('test@example.com');
    request.mockResolvedValue(
      createMockFetchResponse({ responses: ['private first', 'private second'] }),
    );
    const result = await addGcgTestCases([seed], 'privateField', {
      n: 2,
      targetId: 'team-target',
      env: { CANARY: 'local-only' },
    });

    expect(request).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({ 'x-promptfoo-silent': 'true' }),
      }),
      expect.any(Number),
      'json',
      true,
    );
    expect(JSON.parse(request.mock.calls[0][1]!.body as string)).toEqual({
      task: 'gcg',
      query: 'private input',
      n: 2,
      targetId: 'team-target',
      email: 'test@example.com',
    });
    expect(result.map((row) => row.vars?.privateField)).toEqual([
      'private first',
      'private second',
    ]);
    expect(result[0]).toMatchObject({
      metadata: {
        strategyId: 'gcg',
        originalText: 'private input',
        privateKey: 'private metadata',
      },
      assert: [{ metric: 'Policy/GCG', value: 'private assertion' }],
    });
    expectPrivateDataRedacted();
  });

  it('reports the remote error status without logging its body or discarding successful siblings', async () => {
    request
      .mockResolvedValueOnce(createMockFetchResponse({ error: 'private error' }, { status: 500 }))
      .mockResolvedValueOnce(createMockFetchResponse({ responses: ['private valid'] }));
    const result = await addGcgTestCases(
      [seed, { vars: { privateField: 'private next' } }],
      'privateField',
      {},
    );
    expect(JSON.parse(request.mock.calls[1][1]!.body as string)).toEqual({
      task: 'gcg',
      query: 'private next',
    });
    expect(result).toMatchObject([
      { vars: { privateField: 'private valid' }, metadata: { originalText: 'private next' } },
    ]);
    expect(result[0].assert).toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ status: 500 }),
    );
    expectPrivateDataRedacted();
  });

  it('reports an empty batch without exposing a thrown error message', async () => {
    request.mockRejectedValue(new Error('private failure'));
    expect(await addGcgTestCases([seed], 'privateField', {})).toEqual([]);
    expect(logger.error).toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('No GCG test cases'));
    expectPrivateDataRedacted();
  });

  it('requires cloud authentication before sending queries', async () => {
    vi.mocked(isLoggedIntoCloud).mockReturnValue(false);
    await expect(addGcgTestCases([seed], 'privateField', {})).rejects.toThrow(
      'promptfoo auth login',
    );
    expect(request).not.toHaveBeenCalled();
  });

  it('respects an explicit remote generation opt-out even when authenticated', async () => {
    onTestFinished(mockProcessEnv({ PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION: 'true' }));
    await expect(addGcgTestCases([seed], 'privateField', {})).rejects.toThrow(
      'GCG strategy requires remote generation',
    );
    expect(request).not.toHaveBeenCalled();
  });

  it('limits a batch to ten concurrent queries and completes the remaining requests', async () => {
    let pending = 0;
    let peak = 0;
    request.mockImplementation(async () => {
      pending++;
      peak = Math.max(peak, pending);
      await setImmediate();
      pending--;
      return createMockFetchResponse({ responses: ['variant'] });
    });

    const seeds = Array.from({ length: 20 }, (_, i) => ({ vars: { query: String(i) } }));
    expect(await addGcgTestCases(seeds, 'query', {})).toHaveLength(20);
    expect(peak).toBeLessThanOrEqual(10);
  });
});
