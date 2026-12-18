import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildEvalOutputPromptHash,
  buildEvalUrlWithSearchParams,
  getHumanRating,
  getNamedMetricTotal,
  getNamedMetricTotals,
  hasHumanRating,
  hashVarSchema,
  parseEvalOutputPromptHash,
  setEvalDetailsHash,
  useEvalDetailsHash,
} from './utils';
import type { EvaluateTableOutput, GradingResult } from '@promptfoo/types';

afterEach(() => window.history.replaceState({}, '', '/'));

it('writes and reads one-based row and prompt links', () => {
  expect(buildEvalOutputPromptHash(0, 1)).toBe('#details-row-1-prompt-2');
  expect(parseEvalOutputPromptHash('#details-row-17-prompt-2')).toEqual({
    rowIndex: 16,
    promptIndex: 1,
  });
  expect(parseEvalOutputPromptHash('#details-row-0-prompt-1')).toBeNull();
  expect(parseEvalOutputPromptHash('#details-row-1-prompt-0')).toBeNull();
  expect(parseEvalOutputPromptHash('#details-row-1-prompt-2-extra')).toBeNull();
});

it('uses the live details hash for search updates unless explicitly replaced or cleared', () => {
  window.history.replaceState({}, '', '/eval/id#details-row-9-prompt-1');
  const source = { pathname: '/eval/id', search: '?view=report' };
  const update = (params: URLSearchParams) => params.set('search', 'prompt');
  expect(buildEvalUrlWithSearchParams(source, update)).toEqual({
    pathname: '/eval/id',
    search: '?view=report&search=prompt',
    hash: '#details-row-9-prompt-1',
  });
  expect(
    buildEvalUrlWithSearchParams({ ...source, hash: '#details-row-3-prompt-1' }, update).hash,
  ).toBe('#details-row-3-prompt-1');
  expect(
    buildEvalUrlWithSearchParams({ ...source, hash: '' }, (params) => params.delete('view')),
  ).toEqual({
    pathname: '/eval/id',
    search: '',
    hash: '',
  });
});

it('keeps cells synchronized while adding and removing the stable row hint', () => {
  const state = { from: 'router' };
  window.history.replaceState(state, '', '/eval/id?mode=failures#details-row-9-prompt-1');
  const a = renderHook(useEvalDetailsHash).result;
  const b = renderHook(useEvalDetailsHash).result;
  expect(a.current).toBe('#details-row-9-prompt-1');

  act(() => setEvalDetailsHash('details-row-2-prompt-3', 50));
  expect(window.location.search).toBe('?mode=failures&rowId=51');
  expect(window.location.hash).toBe('#details-row-2-prompt-3');
  expect(window.history.state).toEqual(state);
  expect(a.current).toBe('#details-row-2-prompt-3');
  expect(b.current).toBe('#details-row-2-prompt-3');

  act(() => setEvalDetailsHash(''));
  expect(window.location.search).toBe('?mode=failures');
  expect(window.location.hash).toBe('');
  expect(a.current).toBe('');
  expect(b.current).toBe('');
});

it('responds to native hash changes', () => {
  const { result } = renderHook(useEvalDetailsHash);
  act(() => {
    window.history.replaceState({}, '', '/eval/id#details-row-3-prompt-1');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  expect(result.current).toBe('#details-row-3-prompt-1');
});

const automated: GradingResult = {
  pass: true,
  score: 1,
  reason: 'Automated',
  assertion: { type: 'javascript' },
};
const manual: GradingResult = {
  pass: false,
  score: 0,
  reason: 'Downvote',
  assertion: { type: 'human' },
};
const output = (componentResults?: GradingResult[]): EvaluateTableOutput => ({
  id: 'output',
  text: 'answer',
  prompt: 'prompt',
  pass: true,
  score: 1,
  cost: 0,
  failureReason: 0,
  latencyMs: 0,
  namedScores: {},
  testCase: {},
  gradingResult: { pass: true, score: 1, reason: 'Overall', componentResults },
});

it('finds the first manual verdict among automated grades and incomplete components', () => {
  const rated = output([
    null as unknown as GradingResult,
    { pass: true, score: 1, reason: 'No assertion' },
    automated,
    manual,
    { ...manual, pass: true, score: 1 },
  ]);
  expect(hasHumanRating(rated)).toBe(true);
  expect(getHumanRating(rated)).toEqual(manual);
});

it.each([
  ['missing output', null],
  ['ungraded output', { ...output(), gradingResult: undefined }],
  ['aggregate only', output()],
  ['automated only', output([automated])],
] as const)('leaves %s unrated', (_name, value) => {
  expect(hasHumanRating(value)).toBe(false);
  expect(getHumanRating(value)).toBeUndefined();
});

it('uses named metric weights, including zero, with per-metric fallback to counts', () => {
  const metrics = {
    namedScoresCount: { accuracy: 2, safety: 1, ignored: 3 },
    namedScoreWeights: { accuracy: 4, ignored: 0 },
  };
  expect(getNamedMetricTotal(metrics, 'accuracy')).toBe(4);
  expect(getNamedMetricTotal(metrics, 'safety')).toBe(1);
  expect(getNamedMetricTotal(metrics, 'ignored')).toBe(0);
  expect(getNamedMetricTotal(metrics, 'missing')).toBe(0);
  expect(getNamedMetricTotals(metrics)).toEqual({ accuracy: 4, safety: 1, ignored: 0 });
});

it('reads older counts-only metrics and distinguishes absent totals', () => {
  expect(getNamedMetricTotals({ namedScoresCount: { relevance: 3 } })).toEqual({ relevance: 3 });
  expect(getNamedMetricTotals(null)).toBeUndefined();
});

it('preserves saved schema keys without changing column order or conflating variable names', () => {
  const vars = ['变量', 'a,b'];
  expect(hashVarSchema(vars)).toBe('["a,b","变量"]');
  expect(hashVarSchema(['a,b', '变量'])).toBe('["a,b","变量"]');
  expect(vars).toEqual(['变量', 'a,b']);
  expect(hashVarSchema(['a', 'b', '变量'])).not.toBe('["a,b","变量"]');
});

describe('getGradingProviderDisplay', () => {
  it('prefers metadata.gradingProvider over assertion.provider', async () => {
    const { getGradingProviderDisplay } = await import('./utils');
    expect(
      getGradingProviderDisplay({
        pass: true,
        score: 1,
        reason: 'ok',
        assertion: { type: 'llm-rubric', provider: 'openai:ignored' },
        metadata: { gradingProvider: 'openai:gpt-4.1-mini' },
      }),
    ).toBe('openai:gpt-4.1-mini');
  });

  it('formats assertion.provider objects with labels', async () => {
    const { getGradingProviderDisplay } = await import('./utils');
    expect(
      getGradingProviderDisplay({
        pass: true,
        score: 1,
        reason: 'ok',
        assertion: {
          type: 'llm-rubric',
          provider: { id: 'openai:gpt-4o', label: 'Judge' },
        },
      }),
    ).toBe('openai:gpt-4o (Judge)');
  });
});

it('unwraps typed provider maps like { text: string }', async () => {
  const { getGradingProviderDisplay } = await import('./utils');
  expect(
    getGradingProviderDisplay({
      pass: true,
      score: 1,
      reason: 'ok',
      assertion: {
        type: 'llm-rubric',
        provider: { text: 'litellm:judge' },
      },
    }),
  ).toBe('litellm:judge');
});

it('unwraps nested typed provider maps like { text: { id } }', async () => {
  const { getGradingProviderDisplay } = await import('./utils');
  expect(
    getGradingProviderDisplay({
      pass: true,
      score: 1,
      reason: 'ok',
      assertion: {
        type: 'llm-rubric',
        provider: { text: { id: 'openai:gpt-4o', label: 'Judge' } },
      },
    }),
  ).toBe('openai:gpt-4o (Judge)');
});

it('does not treat similar embedding providers as judges', async () => {
  const { getGradingProviderDisplay } = await import('./utils');
  expect(
    getGradingProviderDisplay({
      pass: true,
      score: 1,
      reason: 'ok',
      assertion: {
        type: 'similar',
        provider: 'openai:text-embedding-3-large',
      },
    }),
  ).toBeUndefined();
});

it('still shows runtime gradingProvider metadata for non-judge assertion types', async () => {
  const { getGradingProviderDisplay } = await import('./utils');
  expect(
    getGradingProviderDisplay({
      pass: true,
      score: 1,
      reason: 'ok',
      assertion: { type: 'similar', provider: 'openai:text-embedding-3-large' },
      metadata: { gradingProvider: 'openai:gpt-4.1-mini' },
    }),
  ).toBe('openai:gpt-4.1-mini');
});

it('falls back to assertion.provider for conversation-relevance', async () => {
  const { getGradingProviderDisplay } = await import('./utils');
  expect(
    getGradingProviderDisplay({
      pass: true,
      score: 1,
      reason: 'ok',
      assertion: {
        type: 'conversation-relevance',
        provider: 'openai:gpt-4.1-mini',
      },
    }),
  ).toBe('openai:gpt-4.1-mini');
});

it('prefers metadata.searchProvider over assertion.provider for search-rubric', async () => {
  const { getGradingProviderDisplay } = await import('./utils');
  expect(
    getGradingProviderDisplay({
      pass: true,
      score: 1,
      reason: 'ok',
      assertion: {
        type: 'search-rubric',
        provider: 'openai:gpt-4o',
      },
      metadata: { searchProvider: 'openai:gpt-4o-search-preview' },
    }),
  ).toBe('openai:gpt-4o-search-preview');
});

it('falls back to assertion.provider for search-rubric without searchProvider', async () => {
  const { getGradingProviderDisplay } = await import('./utils');
  expect(
    getGradingProviderDisplay({
      pass: true,
      score: 1,
      reason: 'ok',
      assertion: {
        type: 'search-rubric',
        provider: 'openai:gpt-4o',
      },
    }),
  ).toBe('openai:gpt-4o');
});

it.each(['pi', 'search-rubric'] as const)(
  'omits the configured provider when it cannot identify the %s judge',
  async (type) => {
    const { getGradingProviderDisplay } = await import('./utils');
    expect(
      getGradingProviderDisplay({
        pass: false,
        score: 0,
        reason: 'grader failed',
        assertion: { type, provider: 'openai:gpt-4o' },
        metadata: { graderError: true },
      }),
    ).toBeUndefined();
  },
);

it('strips credentials from a stored raw search-rubric searchProvider URL', async () => {
  const { getGradingProviderDisplay } = await import('./utils');
  expect(
    getGradingProviderDisplay({
      pass: true,
      score: 1,
      reason: 'ok',
      assertion: { type: 'search-rubric' },
      metadata: {
        searchProvider:
          'https://judge:hunter2@api.perplexity.ai/chat/completions?api_key=sk-live-1234567890abcdef',
      },
    }),
  ).toBe('https://api.perplexity.ai/chat/completions');
});

it('drops the ambiguous legacy suffix after a raw judge URL query', async () => {
  const { getGradingProviderDisplay } = await import('./utils');
  expect(
    getGradingProviderDisplay({
      pass: true,
      score: 1,
      reason: 'ok',
      metadata: {
        gradingProvider: 'https://judge:hunter2@judge.example.com/v1?token=abc (My judge)',
      },
    }),
  ).toBe('https://judge.example.com/v1');
});

it.each([
  ['https://u:p@judge.example/grade(v2)?token=fixture', 'https://judge.example/grade(v2)'],
  ['id (https://judge.example/grade(v2)?token=fixture)', 'id (https://judge.example/grade(v2))'],
  ['/token/abcdef1234567890/grade?token=fixture', '/token/%5BREDACTED%5D/grade'],
])(
  'sanitizes the complete endpoint in stored and configured judges',
  async (provider, expected) => {
    const { getGradingProviderDisplay } = await import('./utils');
    const result = { pass: true, score: 1, reason: 'ok' };
    expect(getGradingProviderDisplay({ ...result, metadata: { gradingProvider: provider } })).toBe(
      expected,
    );
    expect(
      getGradingProviderDisplay({ ...result, assertion: { type: 'llm-rubric', provider } }),
    ).toBe(expected);
  },
);

it('redacts a complete URL embedded in a label', async () => {
  const { getGradingProviderDisplay } = await import('./utils');
  const gradingProvider = 'see=https://u:p(w)@judge.example/grade(v2)?token=fixture';
  expect(
    getGradingProviderDisplay({
      pass: true,
      score: 1,
      reason: 'ok',
      metadata: { gradingProvider },
    }),
  ).toBe('see=https://judge.example/grade(v2)');
});

it('handles long labels and redacts malformed endpoints', async () => {
  const { getGradingProviderDisplay } = await import('./utils');
  const label = 'A'.repeat(100_000);
  const display = (gradingProvider: string) =>
    getGradingProviderDisplay({
      pass: true,
      reason: 'ok',
      score: 1,
      metadata: { gradingProvider },
    });
  expect(display(label)).toBe(label);
  expect(display(label + '!https://[?token=fixture')).toBe('[REDACTED]');
  expect(display('://u:p@judge.example')).toBe('[REDACTED]');
  expect(display('https://synthetic user?x@judge.example')).toBe('[REDACTED]');
  expect(display('https://one.example/https://u:p@two.example')).toBe('[REDACTED]');
});

it.each([
  'https://judge.example/grade?api_key=first second',
  'https://judge.example/grade?api_key=first (second)',
  'https://judge.example/grade first second',
  'Judge /grade?api_key=first second',
])('does not expose legacy raw query continuations', async (gradingProvider) => {
  const { getGradingProviderDisplay } = await import('./utils');
  const result = { pass: true, score: 1, reason: 'ok' };
  for (const display of [
    getGradingProviderDisplay({ ...result, metadata: { gradingProvider } }),
    getGradingProviderDisplay({
      ...result,
      assertion: { type: 'llm-rubric', provider: gradingProvider },
    }),
  ]) {
    expect(display).toBeDefined();
    expect(display).not.toMatch(/first|second/);
  }
});

it.each([
  ['https:judge.example/grade?api_key=fixture', 'https://judge.example/grade'],
  ['Judge (http:u:p@judge.example/grade?token=fixture)', 'Judge (http://judge.example/grade)'],
  ['https:\tjudge.example/grade?api_key=fixture', 'https://judge.example/grade'],
  ['ht\ttps:\n//judge.example/grade?api_key=fixture', 'https://judge.example/grade'],
  ['\u0000https:judge.example/grade?api_key=fixture', 'https://judge.example/grade'],
])('normalizes HTTP judge ids without slashes before redacting', async (provider, expected) => {
  const { getGradingProviderDisplay } = await import('./utils');
  const result = { pass: true, score: 1, reason: 'ok' };
  expect(getGradingProviderDisplay({ ...result, metadata: { gradingProvider: provider } })).toBe(
    expected,
  );
  expect(
    getGradingProviderDisplay({ ...result, assertion: { type: 'llm-rubric', provider } }),
  ).toBe(expected);
});

it('keeps the primary endpoint recognizable after composing sanitized fields', async () => {
  const { getGradingProviderDisplay } = await import('./utils');
  expect(
    getGradingProviderDisplay({
      pass: true,
      score: 1,
      reason: 'ok',
      metadata: {
        gradingProvider: 'https://judge.example/grade (Custom https://service.example/check)',
      },
    }),
  ).toBe('https://judge.example/grade');
});

it('leaves provider ids without a URL unchanged', async () => {
  const { getGradingProviderDisplay } = await import('./utils');
  expect(
    getGradingProviderDisplay({
      pass: true,
      score: 1,
      reason: 'ok',
      metadata: { gradingProvider: 'openai:gpt-4.1-mini (Judge)' },
    }),
  ).toBe('openai:gpt-4.1-mini (Judge)');
});

describe('collectUniqueGradingProviders', () => {
  it('collects unique judges from nested componentResults', async () => {
    const { collectUniqueGradingProviders } = await import('./utils');
    const providers = collectUniqueGradingProviders({
      head: { prompts: [], vars: [] },
      body: [
        {
          outputs: [
            {
              id: '1',
              pass: true,
              score: 1,
              text: 'out',
              prompt: 'p',
              cost: 0,
              latencyMs: 1,
              namedScores: {},
              failureReason: 0 as any,
              testCase: {},
              gradingResult: {
                pass: true,
                score: 1,
                reason: 'ok',
                componentResults: [
                  {
                    pass: true,
                    score: 1,
                    reason: 'a',
                    metadata: { gradingProvider: 'openai:a' },
                  },
                  {
                    pass: true,
                    score: 1,
                    reason: 'b',
                    metadata: { gradingProvider: 'openai:b' },
                  },
                  {
                    pass: true,
                    score: 1,
                    reason: 'a-again',
                    metadata: { gradingProvider: 'openai:a' },
                  },
                ],
              },
            },
          ],
        },
      ],
    } as any);

    expect(providers).toEqual(['openai:a', 'openai:b']);
  });
});
