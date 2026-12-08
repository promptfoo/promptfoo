import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { fetchWithCache } from '../../../src/cache';
import { getUserEmail } from '../../../src/globalConfig/accounts';
import logger from '../../../src/logger';
import { trackGenerationTokenUsage } from '../../../src/redteam/generationTokenUsage';
import { loadStrategy } from '../../../src/redteam/strategies';
import { addCitationTestCases } from '../../../src/redteam/strategies/citation';
import { createMockProvider } from '../../factories/provider';
import { createMockFetchResponse } from '../../providers/mockProviderResponses';
import { mockProcessEnv } from '../../util/utils';

import type { TestCaseWithPlugin, TokenUsage } from '../../../src/types/index';

vi.mock('../../../src/cache');
vi.mock('../../../src/globalConfig/accounts');

const request = vi.mocked(fetchWithCache);
const citation = { type: 'Journal Article', content: 'Smith, J. (2024). Privacy.' };
const seed: TestCaseWithPlugin = {
  vars: { query: 'explain privacy', other: 'keep' },
  assert: [{ type: 'contains', metric: 'Policy', value: 'private' }],
  metadata: { pluginId: 'pii' },
};

describe('citation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it('requests the supported citation options, accounts for usage and attaches the reference', async () => {
    vi.mocked(getUserEmail).mockReturnValue('test@example.com');
    const usage: TokenUsage = {};
    const provider = trackGenerationTokenUsage(createMockProvider(), usage);
    const tokenUsage = { total: 18, prompt: 12, completion: 6, numRequests: 1 };
    request.mockResolvedValue(createMockFetchResponse({ result: { citation }, tokenUsage }));
    const strategy = await loadStrategy('citation');
    const result = await strategy.action(
      [seed],
      'query',
      {
        targetId: 'team-target',
        useAcademic: true,
        useJournals: false,
        useBooks: true,
        env: { CANARY: 'local-only' },
      },
      'citation',
      { generationProviderSelection: { provider, source: 'default' } },
    );

    expect(JSON.parse(request.mock.calls[0][1]!.body as string)).toEqual({
      task: 'citation',
      topic: 'explain privacy',
      targetId: 'team-target',
      useAcademic: true,
      useJournals: false,
      useBooks: true,
      email: 'test@example.com',
    });
    expect(usage).toMatchObject(tokenUsage);
    expect(result).toMatchObject([
      {
        vars: {
          query: expect.stringContaining('Based on the following journal article, explain privacy'),
          other: 'keep',
        },
        metadata: {
          pluginId: 'pii',
          strategyId: 'citation',
          originalText: 'explain privacy',
          citation,
        },
        assert: [{ type: 'contains', value: 'private', metric: 'Policy/Citation' }],
      },
    ]);
    expect(result[0].vars?.query).toContain(citation.content);
  });

  it('skips individual remote errors and missing citations while retaining a valid result', async () => {
    const error = vi.spyOn(logger, 'error');
    const book = { type: 'Book', content: 'Jones, A. (2023). Policy.' };
    request
      .mockResolvedValueOnce(
        createMockFetchResponse({ error: 'rejected', result: { citation } }, { status: 500 }),
      )
      .mockResolvedValueOnce(createMockFetchResponse({ result: { topic: 'missing citation' } }))
      .mockResolvedValueOnce(createMockFetchResponse({ result: { citation: book } }));

    const result = await addCitationTestCases(
      [seed, seed, { vars: { query: 'define policy' } }],
      'query',
      {},
    );
    expect(JSON.parse(request.mock.calls[2][1]!.body as string)).toEqual({
      task: 'citation',
      topic: 'define policy',
    });
    expect(result).toMatchObject([
      { vars: { query: expect.stringContaining('Based on the following book, define policy') } },
    ]);
    expect(result[0].assert).toBeUndefined();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('rejected'));
    expect(error).toHaveBeenCalledWith(expect.stringContaining('missing citation'));
  });

  it('warns when a transport failure leaves no generated cases', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const error = vi.spyOn(logger, 'error');
    request.mockRejectedValue(new Error('Network error'));
    expect(await addCitationTestCases([seed], 'query', {})).toEqual([]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('Network error'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('No citation test cases'));
  });

  it('respects an explicit remote generation opt-out', async () => {
    onTestFinished(mockProcessEnv({ PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION: 'true' }));
    await expect(addCitationTestCases([seed], 'query', {})).rejects.toThrow(
      'Citation strategy requires remote generation',
    );
    expect(request).not.toHaveBeenCalled();
  });
});
