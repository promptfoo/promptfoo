import { mockClipboard } from '@app/tests/browserMocks';
import { useTestTimers } from '@app/tests/timers';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { EvaluationPanel } from './EvaluationPanel';
import type { GradingResult } from '@promptfoo/types';

describe('copy feedback', () => {
  const gradingResults: GradingResult[] = [
    {
      pass: true,
      score: 1,
      reason: 'Test reason',
      assertion: { type: 'contains', value: 'expected value' },
    },
  ];

  function setupCopyFeedback() {
    const timers = useTestTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    return { timers, user: userEvent.setup({ advanceTimers: timers.advanceBy }) };
  }

  async function interact(action: () => Promise<void>) {
    await act(async () => {
      const interaction = action();
      await vi.advanceTimersByTimeAsync(0);
      await interaction;
    });
  }

  it('clears pending value and reason feedback timers when unmounted', async () => {
    const { timers, user } = setupCopyFeedback();
    const writeText = vi.fn().mockResolvedValue(undefined);
    mockClipboard({ writeText });
    const { unmount } = render(<EvaluationPanel gradingResults={gradingResults} />, {
      reactStrictMode: true,
    });

    await interact(() => user.hover(screen.getByText('expected value')));
    await interact(() => user.click(screen.getByLabelText('Copy assertion value 0')));
    await interact(() => user.hover(screen.getByText('Test reason')));
    await interact(() => user.click(screen.getByLabelText('Copy assertion reason 0')));
    expect(writeText.mock.calls).toEqual([['expected value'], ['Test reason']]);
    expect(timers.getTimerCount()).toBe(2);

    unmount();
    expect(timers.getTimerCount()).toBe(0);
  });

  it('does not schedule feedback after a pending clipboard write resolves on unmount', async () => {
    const { timers, user } = setupCopyFeedback();
    let resolveWrite!: () => void;
    const writeText = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveWrite = resolve;
        }),
    );
    mockClipboard({ writeText });
    const { unmount } = render(<EvaluationPanel gradingResults={gradingResults} />);

    await interact(() => user.hover(screen.getByText('expected value')));
    await interact(() => user.click(screen.getByLabelText('Copy assertion value 0')));
    expect(writeText).toHaveBeenCalledWith('expected value');
    unmount();
    await act(async () => resolveWrite());

    expect(timers.getTimerCount()).toBe(0);
  });

  it('keeps copy feedback available after hover until its two-second deadline', async () => {
    const { timers, user } = setupCopyFeedback();
    mockClipboard({ writeText: vi.fn().mockResolvedValue(undefined) });
    render(<EvaluationPanel gradingResults={gradingResults} />);
    const value = screen.getByText('expected value');
    await interact(() => user.hover(value));
    const button = screen.getByLabelText('Copy assertion value 0');
    await interact(() => user.click(button));
    expect(button.querySelector('.lucide-check')).toBeInTheDocument();
    await interact(() => user.unhover(button));
    act(() => timers.advanceBy(1999));
    expect(button).toBeVisible();
    act(() => timers.advanceBy(1));
    expect(button).not.toBeInTheDocument();
    expect(timers.getTimerCount()).toBe(0);
  });

  it('shows a Judge column when gradingProvider metadata is present', () => {
    const gradingResults: GradingResult[] = [
      {
        pass: true,
        score: 1,
        reason: 'Looks good',
        assertion: { type: 'llm-rubric', value: 'be helpful' },
        metadata: { gradingProvider: 'openai:gpt-4.1-mini' },
      },
    ];

    render(<EvaluationPanel gradingResults={gradingResults} />);

    expect(screen.getByText('Judge')).toBeInTheDocument();
    expect(screen.getByText('openai:gpt-4.1-mini')).toBeInTheDocument();
  });

  it('falls back to assertion.provider when gradingProvider metadata is missing', () => {
    const gradingResults: GradingResult[] = [
      {
        pass: true,
        score: 1,
        reason: 'Looks good',
        assertion: {
          type: 'llm-rubric',
          value: 'be helpful',
          provider: 'anthropic:claude-sonnet-4',
        },
      },
    ];

    render(<EvaluationPanel gradingResults={gradingResults} />);

    expect(screen.getByText('Judge')).toBeInTheDocument();
    expect(screen.getByText('anthropic:claude-sonnet-4')).toBeInTheDocument();
  });

  it('does not show a Judge column when no grading provider is available', () => {
    const gradingResults: GradingResult[] = [
      {
        pass: true,
        score: 1,
        reason: 'Contains expected text',
        assertion: { type: 'contains', value: 'hello' },
      },
    ];

    render(<EvaluationPanel gradingResults={gradingResults} />);

    expect(screen.queryByText('Judge')).not.toBeInTheDocument();
  });

  it('does not treat similar embedding providers as Judges', () => {
    const gradingResults: GradingResult[] = [
      {
        pass: true,
        score: 1,
        reason: 'Similar enough',
        assertion: {
          type: 'similar',
          value: 'hello',
          provider: 'openai:text-embedding-3-large',
        },
      },
    ];

    render(<EvaluationPanel gradingResults={gradingResults} />);

    expect(screen.queryByText('Judge')).not.toBeInTheDocument();
    expect(screen.queryByText('openai:text-embedding-3-large')).not.toBeInTheDocument();
  });
});

const pass = { pass: true, score: 1, reason: 'passed' };
const fail = { pass: false, score: 0.25, reason: 'failed' };

it('distinguishes rendered, unchanged and absent assertion values, including objects and falsey values', () => {
  const results = [
    {
      assertion: { type: 'is-json', value: { name: '{{name}}' } },
      metadata: { renderedAssertionValue: { name: 'alice' } },
    },
    {
      assertion: { type: 'contains', value: 'unchanged' },
      metadata: { renderedAssertionValue: 'unchanged' },
    },
    {
      assertion: { type: 'contains', value: 'fallback' },
      metadata: { renderedAssertionValue: null },
    },
    { assertion: { type: 'equals', value: '{{count}}' }, metadata: { renderedAssertionValue: 0 } },
  ].map((result) => ({ ...pass, ...result })) as unknown as GradingResult[];
  render(<EvaluationPanel gradingResults={results} />);
  const values = screen
    .getAllByRole('row')
    .slice(1)
    .map((row) => within(row).getAllByRole('cell')[3]);
  expect(values[0]).toHaveTextContent(/"name": "alice".*Template:.*"name": "{{name}}"/);
  expect(values[1]).toHaveTextContent(/^unchanged$/);
  expect(values[2]).toHaveTextContent(/^fallback$/);
  expect(values[3]).toHaveTextContent(/0.*Template:.*{{count}}/);
  expect(screen.queryByText('Grading Prompts')).not.toBeInTheDocument();
});

it('shows the grader output in its own result row and expands its JSON or plain text prompt', async () => {
  const user = userEvent.setup();
  const output = 'Paris is the capital of France.\nFrance is in Europe.';
  render(
    <EvaluationPanel
      gradingResults={[
        {
          ...pass,
          assertion: { type: 'context-relevance' },
          metadata: {
            graderOutputs: { final: output },
            renderedGradingPrompt: '[{"role":"system","content":"Identify claims"}]',
          },
        },
        {
          ...fail,
          assertion: { type: 'llm-rubric' },
          metadata: { renderedGradingPrompt: 'Plain text instructions' },
        },
      ]}
    />,
  );
  const first = screen.getByRole('row', { name: /context-relevance/ });
  expect(within(first).getByText('Grader output')).toBeVisible();
  expect(first.textContent).toContain(output);
  await user.click(screen.getByRole('button', { name: 'context-relevance - Full Grading Prompt' }));
  expect(screen.getByText(/"role": "system"/)).toHaveTextContent('"content": "Identify claims"');
  await user.click(screen.getByRole('button', { name: 'llm-rubric - Full Grading Prompt' }));
  expect(screen.getByText('Plain text instructions')).toBeVisible();
});

it('shows a zero count for an empty assertion set and a dash for an empty leaf', () => {
  const emptySet = { ...pass, metadata: { assertionSet: { type: 'assert-set' } } };
  render(<EvaluationPanel gradingResults={[emptySet, pass]} />);
  const [setRow, leafRow] = rows();
  expect(setRow.children[3]).toHaveTextContent('0 nested assertions');
  expect(leafRow.children[3]).toHaveTextContent(/^-$/);
});

const child: GradingResult = { ...pass, assertion: { type: 'contains', value: 'deep' } };
const sibling: GradingResult = { ...fail, assertion: { type: 'equals', value: 'sibling' } };
const nested = {
  ...pass,
  componentResults: [child],
  metadata: { assertionSet: { type: 'assert-set', metric: 'inner', assertionCount: 1 } },
};
const parent = {
  ...fail,
  componentResults: [nested, sibling],
  metadata: { assertionSet: { type: 'assert-set', metric: 'outer', assertionCount: 2 } },
};
const rows = () => screen.getAllByRole('row').slice(1);

it.each([
  { input: 'hierarchical', results: [parent, child] },
  {
    input: 'flattened legacy',
    results: [parent, structuredClone(nested), structuredClone(sibling), child],
  },
])(
  'shows each child at the right depth and keeps an independent sibling in $input data',
  ({ results }) => {
    render(<EvaluationPanel gradingResults={results} />);
    const [outer, inner, deep, failed, last] = rows();
    expect(rows()).toHaveLength(5);
    expect(outer).toHaveTextContent(/outer.*assert-set.*2 nested assertions/);
    expect(inner).toHaveTextContent(/inner.*assert-set.*1 nested assertion/);
    expect(deep).toHaveTextContent(/1.00.*contains.*deep.*passed/);
    expect(failed).toHaveTextContent(/0.25.*equals.*sibling.*failed/);
    expect(last).toHaveTextContent(/contains.*deep/);
    expect(deep.querySelector('.lucide-circle-check')).toBeInTheDocument();
    expect(failed.querySelector('.lucide-circle-x')).toBeInTheDocument();
    const indent = (row: HTMLElement, type: string) =>
      parseFloat(within(row).getByText(type).parentElement!.style.paddingLeft);
    expect(indent(deep, 'contains')).toBeGreaterThan(indent(failed, 'equals'));
    expect(indent(failed, 'equals')).toBeGreaterThan(indent(last, 'contains'));
  },
);

it('discards malformed set counts and keeps adjacent results with different descendants', () => {
  const other: GradingResult = { ...child, reason: 'different child' };
  render(
    <EvaluationPanel
      gradingResults={[
        {
          ...pass,
          componentResults: [nested],
          metadata: {
            assertionSet: { type: 'assert-set', assertionCount: '7', metric: 'invalid' },
          },
        },
        { ...nested, componentResults: [other] },
      ]}
    />,
  );
  expect(rows()).toHaveLength(5);
  expect(rows()[0]).toHaveTextContent(/assert-set.*1 nested assertion/);
  expect(rows()[0]).not.toHaveTextContent('invalid');
  expect(rows()[4]).toHaveTextContent('different child');
});
