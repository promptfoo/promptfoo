import { beforeEach, describe, expect, it, vi } from 'vitest';
import { matchesSearchRubric } from '../../src/matchers/search';
import { getDefaultWebSearchProvider } from '../../src/providers/defaults';
import { loadApiProvider } from '../../src/providers/index';

import type { ApiProvider } from '../../src/types/index';

vi.mock('../../src/providers/index', () => ({ loadApiProvider: vi.fn() }));
vi.mock('../../src/providers/defaults', () => ({ getDefaultWebSearchProvider: vi.fn() }));

describe('matchesSearchRubric', () => {
  const textGrader = { id: () => 'openai:gpt-4o', callApi: vi.fn<ApiProvider['callApi']>() };
  const searchGrader = {
    id: () => 'openai:gpt-5.5-2026-04-23',
    hasWebSearchCapability: () => true,
    callApi: vi.fn<ApiProvider['callApi']>(),
  };

  beforeEach(() => {
    vi.resetAllMocks();
    searchGrader.callApi.mockResolvedValue({
      output: JSON.stringify({ pass: true, score: 1, reason: 'web search ok' }),
      tokenUsage: { total: 5, prompt: 3, completion: 2 },
    });
    vi.mocked(loadApiProvider).mockResolvedValue(textGrader);
    vi.mocked(getDefaultWebSearchProvider).mockResolvedValue(searchGrader);
  });

  it('resolves string grading providers before checking web search capability', async () => {
    const result = await matchesSearchRubric('Confirm current facts', 'output', {
      provider: 'openai:responses:gpt-5.5-2026-04-23',
    });

    expect(vi.mocked(loadApiProvider).mock.calls[0][0]).toBe('openai:responses:gpt-5.5-2026-04-23');
    expect(textGrader.callApi).not.toHaveBeenCalled();
    expect(searchGrader.callApi).toHaveBeenCalledTimes(1);
    expect(result).toEqual(
      expect.objectContaining({
        pass: true,
        score: 1,
        reason: 'web search ok',
      }),
    );
  });

  it('keeps reserved output and rubric vars ahead of user vars', async () => {
    vi.mocked(loadApiProvider).mockResolvedValue(searchGrader);

    await matchesSearchRubric(
      'rubric from assertion',
      'output from provider',
      {
        provider: 'openai:responses:gpt-5.5-2026-04-23',
        rubricPrompt: 'output={{ output }}\nrubric={{ rubric }}\nextra={{ extra }}',
      },
      {
        output: 'vars output sentinel',
        rubric: 'vars rubric sentinel',
        extra: 'kept user var',
      },
    );

    const callApiMock = searchGrader.callApi;
    const [prompt, callApiContext] = callApiMock.mock.calls[0];
    expect(prompt).toContain('output=output from provider');
    expect(prompt).toContain('rubric=rubric from assertion');
    expect(prompt).toContain('extra=kept user var');
    expect(prompt).not.toContain('vars output sentinel');
    expect(prompt).not.toContain('vars rubric sentinel');
    expect(callApiContext?.vars).toMatchObject({
      output: 'output from provider',
      rubric: 'rubric from assertion',
      extra: 'kept user var',
    });
  });

  it('throws when grading config is missing', async () => {
    await expect(matchesSearchRubric('Confirm current facts', 'output')).rejects.toThrow(
      'Cannot grade output without grading config',
    );
  });

  it('uses configured providers that already support web search', async () => {
    vi.mocked(loadApiProvider).mockResolvedValue(searchGrader);
    searchGrader.callApi.mockResolvedValue({
      output: { pass: true, score: 1, reason: 'verified', searchResults: ['source'] },
    });

    const result = await matchesSearchRubric('Confirm current facts', 'output', {
      provider: 'openai:responses:gpt-5.5-2026-04-23',
    });

    expect(getDefaultWebSearchProvider).not.toHaveBeenCalled();
    expect(searchGrader.callApi).toHaveBeenCalledTimes(1);
    expect(result.metadata).toEqual({
      searchProvider: 'openai:gpt-5.5-2026-04-23',
      searchResults: ['source'],
    });
  });

  it('applies assertion thresholds to parsed search results', async () => {
    searchGrader.callApi.mockResolvedValue({
      output: JSON.stringify({ pass: true, score: 0.4, reason: 'too weak' }),
    });

    await expect(
      matchesSearchRubric(
        'Confirm current facts',
        'output',
        {},
        {},
        { type: 'search-rubric', value: 'Confirm current facts', threshold: 0.5 },
      ),
    ).resolves.toEqual(
      expect.objectContaining({
        pass: false,
        score: 0.4,
        reason: 'too weak',
      }),
    );
  });

  it('returns a failure when the search provider returns no output', async () => {
    searchGrader.callApi.mockResolvedValue({
      error: 'search unavailable',
    });

    await expect(matchesSearchRubric('Confirm current facts', 'output', {})).resolves.toEqual(
      expect.objectContaining({
        pass: false,
        score: 0,
        reason: 'Search rubric evaluation failed: search unavailable',
        // Tagged so inverse-aware callers propagate the failure verbatim
        // instead of flipping a transport error into a spurious pass.
        metadata: { graderError: true, searchProvider: searchGrader.id() },
      }),
    );
  });

  it.each([
    'service unavailable',
    'verdict includes "pass": true',
    '{}',
    '{"score": 0}',
    '{"pass": "false"}',
    '{"pass": null}',
  ])('tags an unusable search verdict as a grader failure: %s', async (output) => {
    searchGrader.callApi.mockResolvedValue({
      output,
      tokenUsage: { total: 5, prompt: 3, completion: 2 },
    });

    await expect(matchesSearchRubric('Confirm current facts', 'output', {})).resolves.toEqual(
      expect.objectContaining({
        pass: false,
        score: 0,
        reason:
          'Search rubric evaluation failed: Expected a JSON object with a boolean "pass" field',
        metadata: { graderError: true, searchProvider: searchGrader.id() },
        tokensUsed: { total: 5, prompt: 3, completion: 2 },
      }),
    );
  });

  it('accepts a valid negative verdict inside surrounding text', async () => {
    searchGrader.callApi.mockResolvedValue({
      output: 'Search complete.\n```json\n{"pass": false, "reason": "Fact is incorrect"}\n```',
    });

    await expect(matchesSearchRubric('Confirm current facts', 'output', {})).resolves.toEqual(
      expect.objectContaining({
        pass: false,
        score: 0,
        reason: 'Fact is incorrect',
        metadata: { searchResults: [], searchProvider: searchGrader.id() },
      }),
    );
  });

  it('throws when no web search provider can be resolved', async () => {
    vi.mocked(getDefaultWebSearchProvider).mockResolvedValue(undefined);

    await expect(matchesSearchRubric('Confirm current facts', 'output', {})).rejects.toThrow(
      'search-rubric requires a search-enabled grader',
    );
  });
});
