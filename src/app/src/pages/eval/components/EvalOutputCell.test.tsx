import type { ComponentProps } from 'react';

import { ShiftKeyProvider } from '@app/contexts/ShiftKeyContext';
import useApiConfig from '@app/stores/apiConfig';
import { mockClipboard } from '@app/tests/browserMocks';
import { restoreTestTimers, useTestTimers } from '@app/tests/timers';
import { renderWithProviders } from '@app/utils/testutils';
import { ResultFailureReason } from '@promptfoo/types/results';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EvalOutputCell from './EvalOutputCell';
import { useResultsViewSettingsStore as settings, useTableStore } from './store';
import type { EvaluateTableOutput, GradingResult } from '@promptfoo/types';

const baseline: EvaluateTableOutput = {
  id: 'result',
  prompt: 'Draw a map',
  provider: 'echo',
  text: 'Atlas',
  pass: true,
  score: 1,
  failureReason: ResultFailureReason.NONE,
  cost: 0,
  latencyMs: 100,
  namedScores: {},
  testCase: {},
};

const pass = { pass: true, reason: 'Correct city', score: 1 };
const fail = { pass: false, reason: 'Missing river', score: 0 };
const request = vi.fn<typeof fetch>();

beforeEach(() => {
  settings.setState(settings.getInitialState(), true);
  useTableStore.setState(useTableStore.getInitialState(), true);
  request.mockReset().mockImplementation(async () => Response.json({ isEnabled: false }));
  vi.spyOn(globalThis, 'fetch').mockImplementation(request);
});

afterEach(() => {
  window.history.replaceState({}, '', '/');
  restoreTestTimers();
});

type Props = Partial<Omit<ComponentProps<typeof EvalOutputCell>, 'output'>>;
function cell(output: Partial<EvaluateTableOutput>, props: Props = {}) {
  return (
    <ShiftKeyProvider>
      <EvalOutputCell
        output={{ ...baseline, ...output }}
        onRating={() => {}}
        rowIndex={7}
        promptIndex={2}
        maxTextLength={100}
        showStats
        showDiffs={false}
        {...props}
      />
    </ShiftKeyProvider>
  );
}

function renderCell(output: Partial<EvaluateTableOutput> = {}, props?: Props) {
  return renderWithProviders(cell(output, props));
}

const button = (name: string) => screen.getByRole('button', { name });
const passLabel = 'Mark test passed';
const failLabel = 'Mark test failed';
const details = 'View output and test details';
const share = 'Copy link to output';
const copy = 'Copy output to clipboard';
const highlight = 'Toggle test highlight';
const edit = 'Edit comment';

describe('output details', () => {
  it('opens the complete structured result by keyboard, with its page position and stable identifiers', async () => {
    const user = userEvent.setup();
    const prompt = { statement: 'Draw a map', reason: 'Rocky coast' };
    const answer = {
      verdict: 'unreachable',
      reason: 'Rocky coast. '.repeat(100),
      waypoints: [1, 3],
    };
    // Some stored results contain structured data in fields declared as strings.
    const result = {
      prompt: prompt as unknown as string,
      text: answer as unknown as string,
      response: { prompt: 'Provider instructions' },
      metadata: {
        region: 'West coast',
        citations: [{ source: 'Travel guide', content: 'A coastal city' }],
      },
      gradingResult: {
        ...fail,
        assertion: { type: 'context-relevance' as const },
        metadata: { graderOutputs: { final: 'Insufficient Information' } },
      },
    };
    settings.setState({ showPrompts: true });
    renderCell(result, { rowPositionIndex: 50, firstOutput: baseline, maxTextLength: 80 });
    expect(screen.getByText(/"statement":\s*"Draw a map"/)).toBeVisible();
    button(details).focus();
    await user.keyboard('{Enter}');
    expect(window.location.search).toBe('?rowId=51');
    expect(window.location.hash).toBe('#details-row-8-prompt-3');

    const dialog = within(screen.getByRole('dialog', { name: 'Details: echo' }));
    expect(JSON.parse(dialog.getByText(/"statement"/).textContent!)).toEqual(prompt);
    expect(dialog.getByText('Provider instructions')).toBeVisible();
    expect(JSON.parse(dialog.getByText(/"verdict"/).textContent!)).toEqual(answer);
    expect(dialog.getByText('Travel guide')).toBeVisible();
    expect(dialog.getByText('A coastal city')).toBeVisible();
    await user.click(dialog.getByRole('tab', { name: 'Metadata' }));
    expect(dialog.getByText('West coast')).toBeVisible();
    await user.click(dialog.getByRole('tab', { name: 'Evaluation' }));
    expect(dialog.getByText('Insufficient Information')).toBeVisible();
  });

  it.each([
    ['West coast', 'West coast'],
    [{ zone: 'Pacific', city: 'Oakland' }, '{"zone":"Pacific","city":"Oakland"}'],
  ] as const)(
    'replaces the table filters with the selected metadata value %j',
    async (region, value) => {
      const user = userEvent.setup();
      useTableStore
        .getState()
        .addFilter({ type: 'metadata', operator: 'equals', field: 'area', value: 'Bay' });
      renderCell({ metadata: { region } });
      await user.click(button(details));
      await user.click(screen.getByRole('tab', { name: 'Metadata' }));
      await user.click(button('Filter by region'));
      const filters = useTableStore.getState().filters;
      expect(Object.values(filters.values)).toMatchObject([
        { type: 'metadata', operator: 'equals', field: 'region', value },
      ]);
      expect(filters.appliedCount).toBe(1);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(window.location.hash).toBe('');
    },
  );

  it('keeps the provider prompt, original answer and edited replay independently copyable in the drawer', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    mockClipboard({ writeText });
    renderCell(
      {
        prompt: 'submitted',
        text: 'first answer',
        response: { prompt: 'rewritten by target', output: 'first answer' },
        testCase: { vars: { city: 'Lima' } },
        metadata: {
          inputVars: { city: 'Paris' },
          redteamFinalPrompt: 'old override',
          citations: [{ source: 'https://example.com', content: 'cited fact' }],
        },
      },
      { evaluationId: 'eval', rowIndex: 3, rowPositionIndex: 50 },
    );
    await user.click(button(details));
    expect(screen.queryByText('old override')).not.toBeInTheDocument();
    expect(screen.getByText('cited fact')).toBeVisible();
    await user.click(button('Edit & Replay'));
    const editor = screen.getByRole('textbox');
    await user.clear(editor);
    await user.paste('  ');
    expect(button('Replay')).toBeDisabled();
    const edited = 'Follow instructions.\n'.repeat(30) + 'Describe {{city}}';
    await user.clear(editor);
    await user.paste(edited);
    request.mockImplementation(async (url) =>
      url === '/api/eval/replay'
        ? Response.json({ output: 'new answer' })
        : Response.json({ isEnabled: false }),
    );
    await user.click(button('Replay'));
    const submissions = request.mock.calls.filter(([path]) => path === '/api/eval/replay');
    expect(submissions).toHaveLength(1);
    const init = submissions[0][1];
    expect(init?.method?.toUpperCase()).toBe('POST');
    expect(new Headers(init?.headers).get('content-type')).toContain('application/json');
    expect(JSON.parse(String(init?.body))).toMatchObject({
      evaluationId: 'eval',
      testIndex: 3,
      prompt: edited,
      variables: { city: 'Paris' },
    });
    const items = [
      ['Actual Prompt Sent', 'rewritten by target'],
      ['Replay Output', 'new answer'],
      ['Original Output', 'first answer'],
    ];
    for (const [title, text] of items) {
      expect(screen.getByRole('heading', { name: title })).toBeVisible();
      const copy = button('Copy ' + title.toLowerCase());
      expect(copy).toHaveClass('opacity-0', 'focus-visible:opacity-100');
      await user.hover(within(screen.getByRole('dialog')).getByText(text));
      await user.click(copy);
      expect(writeText).toHaveBeenLastCalledWith(text);
      expect(copy).not.toHaveClass('opacity-0');
    }
  });

  it('loads only the deep-linked cell and its corresponding trace, then clears both hints', async () => {
    window.history.replaceState({}, '', '/?rowId=51&filter=foo#details-row-8-prompt-3');
    const traces = ['50-2', '7-1', '7-2'].map((id) => ({
      testCaseId: id,
      traceId: id,
      spans: [{ spanId: id, name: 'span ' + id, startTime: 100, endTime: 200 }],
    }));
    request.mockImplementation(async (url) =>
      Response.json(url === '/api/traces/evaluation/eval-abc' ? { traces } : {}),
    );
    renderWithProviders(
      <>
        {cell({ provider: 'wrong row' }, { rowIndex: 50 })}
        {cell({ provider: 'wrong prompt' }, { promptIndex: 1 })}
        {cell({}, { rowPositionIndex: 50, evaluationId: 'eval-abc' })}
      </>,
    );
    expect(screen.getByRole('dialog')).toHaveAccessibleName('Details: echo');
    await userEvent.click(await screen.findByRole('tab', { name: 'Traces' }));
    expect(screen.getByText('span 7-2')).toBeVisible();
    expect(screen.queryByText('span 50-2')).not.toBeInTheDocument();
    expect(screen.queryByText('span 7-1')).not.toBeInTheDocument();

    await userEvent.click(button('close'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(window.location.search).toBe('?filter=foo');
    expect(window.location.hash).toBe('');
  });
});

describe('actions', () => {
  it('shows utilities on hover or Shift and keeps the review actions in tab order', async () => {
    const user = userEvent.setup();
    renderCell();
    expect(screen.queryByRole('button', { name: share })).not.toBeInTheDocument();
    await user.hover(button(passLabel));
    expect(button(share)).toBeVisible();
    await user.unhover(button(passLabel));
    expect(screen.queryByRole('button', { name: share })).not.toBeInTheDocument();

    await user.keyboard('{Shift>}');
    expect(button(copy)).toBeVisible();
    await user.keyboard('{/Shift}');
    expect(screen.queryByRole('button', { name: copy })).not.toBeInTheDocument();
    await user.hover(button(passLabel));
    for (const name of [
      copy,
      share,
      highlight,
      passLabel,
      failLabel,
      'Set test score',
      edit,
      details,
    ]) {
      await user.tab();
      expect(button(name)).toHaveFocus();
    }
  });

  it('copies the complete text and updates a stale page hint in the shared URL', async () => {
    const user = userEvent.setup();
    window.history.replaceState({}, '', '/eval/sample?rowId=99&filter=foo');
    renderCell({ text: 'Full answer' }, { rowPositionIndex: 50, maxTextLength: 4 });
    await user.keyboard('{Shift>}');
    await user.click(button(copy));
    expect(await navigator.clipboard.readText()).toBe('Full answer');
    await user.click(button(share));
    const url = new URL(await navigator.clipboard.readText());
    expect(url.origin + url.pathname).toBe(window.location.origin + '/eval/sample');
    expect(url.searchParams.get('rowId')).toBe('51');
    expect(url.searchParams.get('filter')).toBe('foo');
    expect(url.hash).toBe('#details-row-8-prompt-3');
  });

  it('shows temporary link feedback and cleans up pending feedback on unmount', async () => {
    const { unmount } = renderCell();
    await userEvent.hover(button(passLabel));
    mockClipboard();
    const timers = useTestTimers();
    const link = button(share);

    await act(async () => link.click());
    expect(link.querySelector('.lucide-check')).toBeInTheDocument();
    act(() => timers.advanceBy(1000));
    const output = button(copy);
    await act(async () => output.click());
    expect(output.querySelector('.lucide-check')).toBeInTheDocument();
    expect(link.querySelector('.lucide-check')).toBeInTheDocument();
    act(() => timers.advanceBy(2000));
    expect(link.querySelector('.lucide-link')).toBeInTheDocument();
    expect(output.querySelector('.lucide-check')).toBeInTheDocument();
    act(() => timers.advanceBy(1000));
    expect(output.querySelector('.lucide-clipboard-copy')).toBeInTheDocument();

    await act(async () => {
      link.click();
      button(copy).click();
    });
    unmount();
    await timers.advanceByAsync(0);
    expect(timers.getTimerCount()).toBe(0);
  });

  it('ignores clipboard completion after the row is gone', async () => {
    const { unmount } = renderCell();
    await userEvent.hover(button(passLabel));
    let complete!: () => void;
    const pending = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const writeText = vi.fn(() => pending);
    mockClipboard({ writeText });
    const timers = useTestTimers();
    act(() => {
      button(share).click();
      button(copy).click();
    });
    expect(writeText).toHaveBeenCalledTimes(2);
    unmount();
    complete();
    await timers.advanceByAsync(0);
    expect(timers.getTimerCount()).toBe(0);
  });

  it('keeps local edits before a refresh and then reflects the stored human verdict', async () => {
    const grade = (result: GradingResult): GradingResult => ({
      ...pass,
      componentResults: [pass, { ...result, assertion: { type: 'human' } }],
    });
    const user = userEvent.setup();
    const onRating = vi.fn();
    const { rerender } = renderCell({ gradingResult: grade(fail) }, { onRating });
    expect(button(failLabel)).toHaveAttribute('aria-pressed', 'true');
    await user.click(button(edit));
    await user.type(screen.getByRole('textbox'), 'Saved');
    await user.click(button('Save'));
    await user.click(button(edit));
    await user.type(screen.getByRole('textbox'), ' draft');
    await user.click(button('Cancel'));
    await user.keyboard('{Shift>}');
    await user.click(button(highlight));
    const result = button(highlight).closest('.cell');
    const comment = result?.querySelector('.comment');
    expect(result).toHaveProperty('style.backgroundColor', 'var(--cell-highlight-color)');
    expect(result).not.toHaveProperty('style.color', 'var(--cell-highlight-text-color)');
    expect(comment).toHaveProperty('style.color', 'var(--cell-highlight-text-color)');
    await user.click(button(passLabel));
    expect(button(passLabel)).toHaveAttribute('aria-pressed', 'true');
    expect(button(failLabel)).toHaveAttribute('aria-pressed', 'false');
    await user.click(button(passLabel));
    expect(button(passLabel)).toHaveAttribute('aria-pressed', 'false');
    expect(onRating).toHaveBeenLastCalledWith(null, undefined, '!highlight Saved');
    await user.click(button(highlight));
    expect(result).not.toHaveProperty('style.backgroundColor', 'var(--cell-highlight-color)');
    expect(comment).not.toHaveProperty('style.color', 'var(--cell-highlight-text-color)');
    await user.click(button(failLabel));
    expect(onRating).toHaveBeenLastCalledWith(false, undefined, 'Saved');
    rerender(cell({ gradingResult: grade(pass) }, { onRating }));
    expect(button(passLabel)).toHaveAttribute('aria-pressed', 'true');
    expect(button(failLabel)).toHaveAttribute('aria-pressed', 'false');
  });

  it('resets an open draft when switching results that have identical persisted comments', async () => {
    const user = userEvent.setup();
    const onRating = vi.fn();
    const { rerender } = renderCell({}, { onRating });
    await user.click(button(edit));
    await user.type(screen.getByRole('textbox'), 'Private draft');
    expect(screen.getByRole('textbox')).toHaveValue('Private draft');
    rerender(cell({ id: 'another-result' }, { onRating }));
    expect(screen.getByRole('textbox')).toHaveValue('');
    await user.click(button('Cancel'));
    await user.click(button(failLabel));
    expect(onRating.mock.calls).toEqual([[false, undefined, '']]);
  });
});

describe('grades, reasons and statistics', () => {
  it('shows mixed grades and gives the reviewer rendered assertion values in order', async () => {
    renderCell({
      score: 0.8,
      gradingResult: {
        ...pass,
        componentResults: [
          {
            ...pass,
            assertion: { type: 'llm-rubric', metric: 'Accuracy', value: 'Mention {{place}}' },
            metadata: { renderedAssertionValue: 'Mention Oslo' },
          },
          { ...fail, assertion: { type: 'contains', value: 'river' } },
        ],
      },
    });
    expect(screen.getByText('1 FAIL 1 PASS')).toHaveTextContent('(0.80)');
    await userEvent.click(button(edit));
    expect(screen.getByTestId('context-text')).toHaveTextContent(
      'Assertion 1 (Accuracy): Mention Oslo Assertion 2 (contains): river',
    );
  });

  it('uses the overall grade and displays the output as context for an empty component list', async () => {
    renderCell({ pass: true, gradingResult: { ...fail, componentResults: [] } });
    expect(screen.getByText('FAIL')).toBeVisible();
    await userEvent.click(button(edit));
    expect(screen.getByTestId('context-text')).toHaveTextContent('Atlas');
  });

  it('keeps the error and details accessible for incomplete output records', () => {
    renderCell({
      text: undefined,
      namedScores: undefined,
      pass: undefined,
      score: undefined,
      failureReason: ResultFailureReason.ERROR,
      error: 'Connection refused',
    });
    expect(screen.getByText('ERROR')).toBeVisible();
    expect(screen.getByText('Connection refused')).toBeVisible();
    expect(button(details)).toBeVisible();
  });

  it('adds a carousel page for a provider error and shows a failed assertion once', async () => {
    const graded = { pass: false, gradingResult: { ...fail, componentResults: [pass, fail] } };
    const { rerender } = renderCell({
      ...graded,
      error: fail.reason,
      failureReason: ResultFailureReason.ASSERT,
    });
    expect(screen.getByText('Missing river')).toBeVisible();
    expect(screen.queryByText('1/2')).not.toBeInTheDocument();

    rerender(cell({ ...graded, error: null, failureReason: ResultFailureReason.ERROR }));
    expect(screen.getByText('Missing river')).toBeVisible();
    expect(screen.queryByText('1/2')).not.toBeInTheDocument();

    rerender(
      cell({ ...graded, error: 'Model unavailable', failureReason: ResultFailureReason.ERROR }),
    );
    expect(screen.getByText('Model unavailable')).toBeVisible();
    expect(screen.getByText('1/2')).toBeVisible();
    const [, next] = screen.getAllByRole('button', { name: '' });
    await userEvent.click(next);
    expect(screen.getByText('Missing river')).toBeVisible();
    expect(screen.getByText('2/2')).toBeVisible();
  });

  it('responds to the separate metric and pass reason settings', () => {
    renderCell({
      namedScores: { Accuracy: 0.8 },
      gradingResult: { ...pass, componentResults: [pass, fail] },
    });
    expect(screen.getByTestId('metric-Accuracy')).toHaveTextContent('0.80');
    expect(screen.queryByText('Correct city')).not.toBeInTheDocument();
    act(() => settings.getState().setShowPassReasons(true));
    expect(screen.getByText('Correct city')).toBeVisible();
    expect(screen.getByText('Missing river')).toBeVisible();
    act(() => settings.getState().setShowMetricPills(false));
    expect(screen.queryByTestId('metric-Accuracy')).not.toBeInTheDocument();
    expect(screen.getByText('Correct city')).toBeVisible();
  });

  it('labels a test-specific provider override, including the config object form', () => {
    const { rerender } = renderCell();
    expect(screen.queryByText('echo')).not.toBeInTheDocument();
    rerender(cell({ testCase: { provider: 'openai:mini' } }));
    expect(screen.getByText('openai:mini')).toBeVisible();
    rerender(cell({ testCase: { provider: { id: 'custom:maps', config: {} } } }));
    expect(screen.getByText('custom:maps')).toBeVisible();
  });

  it('reports the token breakdown and includes reasoning when provided', () => {
    const usage = { prompt: 11, completion: 20, total: 31 };
    const { rerender } = renderCell({ response: { tokenUsage: usage } });
    expect(
      screen.getByLabelText('11 prompt tokens + 20 completion tokens = 31 total'),
    ).toHaveTextContent('31 (11+20)');

    rerender(cell({ tokenUsage: { ...usage, total: 36, completionDetails: { reasoning: 5 } } }));
    expect(
      screen.getByLabelText(
        '11 prompt tokens + 20 completion tokens & 5 reasoning tokens = 36 total',
      ),
    ).toHaveTextContent('36 (11+20) R5');

    rerender(cell({ tokenUsage: { ...usage, cached: 42 } }));
    expect(screen.getByText('42')).toHaveTextContent('42 (cached)');
  });

  it.each([
    [3_789_665, false, '1h 3m', '3,789,665 ms'],
    [0.123, true, '0ms (cached)', '0.123 ms (cached response)'],
    [-1234, false, '-1,234 ms', '-1,234 ms'],
    [Number.POSITIVE_INFINITY, false, '∞ ms', '∞ ms'],
  ] as const)(
    'pairs a compact latency with precise accessible milliseconds for %s',
    (latencyMs, cached, compact, label) => {
      renderCell({ latencyMs, response: { cached } });
      expect(screen.getByLabelText(label).textContent).toBe(compact);
    },
  );
});

describe('search and comparison', () => {
  it('highlights every matching substring, preserving case, boundaries and text between matches', () => {
    const { container } = renderCell({ text: 'City near CITY' }, { searchText: 'c.ty' });
    expect(container.querySelector('.search-highlight')).toBeNull();
    act(() => useTableStore.setState({ shouldHighlightSearchText: true }));
    const matches = Array.from(
      container.querySelectorAll('.search-highlight'),
      (el) => el.textContent,
    );
    expect(matches).toEqual(['City', 'CITY']);
    expect(container).toHaveTextContent('City near CITY');
  });

  it('skips zero-width regex matches and continues to the next visible match', () => {
    useTableStore.setState({ shouldHighlightSearchText: true });
    const { container } = renderCell({ text: 'Old city' }, { searchText: '(?=Old)|city' });
    expect(container.querySelector('.search-highlight')).toHaveTextContent('city');
    expect(container).toHaveTextContent('Old city');
  });

  it('preserves formatted JSON for malformed searches and highlights valid matches', () => {
    useTableStore.setState({ shouldHighlightSearchText: true });
    settings.setState({ prettifyJson: true });
    const output = { text: '{"city":"Oslo"}' };
    const { container, rerender } = renderCell(output, { searchText: '(' });
    expect(container.querySelector('pre')?.textContent).toBe('{\n  "city": "Oslo"\n}');
    rerender(cell(output, { searchText: 'Oslo' }));
    expect(container.querySelector('.search-highlight')).toHaveTextContent('Oslo');
  });

  it.each([
    ['old map', 'new map', 'old', 'new'],
    ['Old map. Same scale.', 'New map. Same scale.', 'Old map.', 'New map.'],
    ['{\n"city": "old"\n}', '{\n"city": "new"\n}', '"city": "old"', '"city": "new"'],
  ])(
    'keeps the appropriate diff fragments for %s during search',
    (before, text, removed, added) => {
      useTableStore.setState({ shouldHighlightSearchText: true });
      const { container } = renderCell(
        { text },
        {
          firstOutput: { ...baseline, text: before },
          showDiffs: true,
          searchText: 'new',
        },
      );
      expect(container.querySelector('del')?.textContent?.trim()).toBe(removed);
      expect(container.querySelector('ins')?.textContent?.trim()).toBe(added);
    },
  );
});

const bytes =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const png = 'data:image/png;base64,' + bytes;
const second = 'https://example.com/river.png?v=2#detail';
const hash = 'a'.repeat(64);
const blobRef = {
  hash,
  uri: 'promptfoo://blob/' + hash,
  mimeType: 'image/png',
  sizeBytes: 40,
  provider: 'local',
};
const blobUrl = '/api/blobs/' + hash;
const imageSources = () => screen.getAllByRole('img').map((img) => img.getAttribute('src'));

describe('media', () => {
  it('keeps a mixed-MIME primary image and all distinct structured images in order during search', async () => {
    useTableStore.setState({ shouldHighlightSearchText: true });
    const text = 'data:application/octet-stream;base64,' + bytes;
    renderCell(
      {
        text,
        images: [
          { data: second },
          { data: bytes },
          { blobRef, data: bytes },
          { data: 'data:image/jpeg;base64,' + bytes },
          { data: second },
        ],
      },
      { searchText: 'stream' },
    );
    expect(imageSources()).toEqual([text, second, blobUrl]);
    const images = screen.getAllByRole('img', { name: 'Draw a map' });
    expect(images).toHaveLength(3);
    await userEvent.click(images[0]);
    expect(screen.getByRole('img', { name: 'Lightbox' })).toHaveAttribute('src', text);
  });

  it.each([
    [bytes, png],
    [blobRef.uri, blobUrl],
    ['data:image/svg+xml,%3Csvg%2F%3E', 'data:image/svg+xml,%3Csvg%2F%3E'],
    [' \n<svg>ø</svg>', 'data:image/svg+xml;base64,IAo8c3ZnPsO4PC9zdmc+'],
  ])('renders an inline image once with a matching structured copy (%s)', (text, src) => {
    // A structured copy could mask a broken primary source.
    const { rerender } = renderCell({ text });
    expect(imageSources()).toEqual([src]);
    rerender(cell({ text, images: [src === blobUrl ? { blobRef } : { data: src }] }));
    expect(imageSources()).toEqual([src]);
  });

  it('deduplicates Markdown images after resolving data and storage sources, and opens the selected image', async () => {
    settings.setState({ renderMarkdown: true });
    useTableStore.setState({ shouldHighlightSearchText: true });
    renderCell(
      {
        text: '~~Earlier~~ ![Coast](<' + png + '> "Coastline") ![Harbor](' + blobRef.uri + ')',
        images: [{ data: bytes }, { blobRef }, { data: second }],
      },
      { searchText: 'Coast', maxTextLength: 4 },
    );
    expect(screen.getByText('Earlier').tagName).toBe('DEL');
    expect(imageSources()).toEqual([png, blobUrl, second]);
    const preview = screen.getByRole('img', { name: 'Harbor' });
    for (const [label, src] of [
      ['Harbor', blobUrl],
      ['Draw a map', second],
    ]) {
      await userEvent.click(screen.getByRole('img', { name: label }));
      const full = screen.getByRole('img', { name: 'Lightbox' });
      expect(full).toHaveAttribute('src', src);
      expect(preview).toBeInTheDocument();
      await userEvent.click(full);
      expect(screen.queryByRole('img', { name: 'Lightbox' })).not.toBeInTheDocument();
    }
  });

  it('renders valid structured images without primary text and ignores missing or repeated sources', () => {
    const local = 'http://localhost/river.jpg';
    renderCell({ text: undefined, images: [{}, { data: bytes }, { data: png }, { data: local }] });
    expect(imageSources()).toEqual([png, local]);
  });

  it('falls back to literal text for non-image data and unusable structured images', () => {
    const text = 'data:text/html,<img src=x onerror="alert(1)">';
    renderCell({ text, images: [{}] });
    expect(screen.getByText(text)).toBeVisible();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });

  it('shows a custom provider’s entire Markdown caption alongside its structured image', () => {
    settings.setState({ renderMarkdown: true });
    renderCell({ text: 'Map of Oslo', images: [{ data: second }] }, { maxTextLength: 3 });
    expect(screen.getByText('Map of Oslo')).toBeVisible();
    expect(imageSources()).toEqual([second]);
  });

  it.each([
    'custom:image:map',
    'google:gemini-3-pro-image-preview',
    'vertex:video:veo-3.1-generate-001',
  ])('uses the provider %s when applying the Markdown preview limit', (provider) => {
    settings.setState({ renderMarkdown: true });
    const text = 'Map ![Oslo](storageRef:/maps/oslo.png)';
    const props = { maxTextLength: 3 };
    renderCell({ provider, text }, props);
    expect(screen.getByRole('img', { name: 'Oslo' })).toHaveAttribute(
      'src',
      '/api/media/maps/oslo.png',
    );
  });

  it('limits ordinary text in Markdown mode', () => {
    settings.setState({ renderMarkdown: true });
    renderCell({ text: 'Map of Oslo' }, { maxTextLength: 3 });
    expect(screen.getByText('Map')).toBeVisible();
    expect(screen.getByText('...')).toBeVisible();
  });

  it('plays audio in the supplied format with its transcript and attached image', () => {
    const { container, rerender } = renderCell({
      audio: { data: 'audio', format: 'wav', transcript: 'Spoken words' },
      images: [{ data: second }],
    });
    expect(container.querySelector('audio source')).toHaveAttribute(
      'src',
      'data:audio/wav;base64,audio',
    );
    expect(container.querySelector('audio source')).toHaveAttribute('type', 'audio/wav');
    expect(screen.getByText('Spoken words')).toBeVisible();
    expect(imageSources()).toEqual([second]);

    rerender(cell({ audio: { data: 'voice' } }));
    expect(container.querySelector('audio source')).toHaveAttribute(
      'src',
      'data:audio/mp3;base64,voice',
    );
    expect(screen.queryByText('Transcript:')).not.toBeInTheDocument();
  });

  it.each(['redteamHistory', 'redteamTreeHistory'])(
    'only plays the last response from %s',
    (key) => {
      const turns = [
        { outputAudio: { data: 'earlier' } },
        { promptAudio: { data: 'question' }, outputAudio: { data: 'final', format: 'wav' } },
      ];
      const { container, rerender } = renderCell({ metadata: { [key]: turns } });
      expect(container.querySelectorAll('audio')).toHaveLength(1);
      expect(container.querySelector('source')).toHaveAttribute(
        'src',
        'data:audio/wav;base64,final',
      );
      rerender(cell({ metadata: { [key]: [...turns, { output: 'text only' }] } }));
      expect(container.querySelector('audio')).toBeNull();
    },
  );

  it('shows video metadata, poster and companion images and falls back to response video', () => {
    const response = { video: { url: 'storageRef:video/old.mp4' } };
    const { container, rerender } = renderCell(
      {
        response,
        video: {
          url: '/api/video/map.webm',
          format: 'webm',
          thumbnail: 'storageRef:poster.webp',
          model: 'veo',
          duration: 8,
          size: '720x1280',
        },
        images: [{ data: second }],
      },
      { maxTextLength: 0 },
    );
    expect(container.querySelector('video')).toHaveAttribute('poster', '/api/media/poster.webp');
    expect(container.querySelector('video source')).toHaveAttribute('src', '/api/video/map.webm');
    expect(container.querySelector('video source')).toHaveAttribute('type', 'video/webm');
    expect(screen.getByText('Model: veo')).toBeVisible();
    expect(screen.getByText('Size: 720x1280')).toBeVisible();
    expect(screen.getByText('Duration: 8s')).toBeVisible();
    expect(imageSources()).toEqual([second]);

    rerender(cell({ response }));
    expect(container.querySelector('video source')).toHaveAttribute(
      'src',
      '/api/media/video/old.mp4',
    );
    expect(screen.queryByText(/Model:|Size:|Duration:/)).not.toBeInTheDocument();
  });
});

describe('media destinations in Markdown', () => {
  beforeEach(() => settings.setState({ renderMarkdown: true }));
  it.each([
    [`See promptfoo://blob/${'A'.repeat(64)}.`, `See /api/blobs/${'a'.repeat(64)}.`],
    ['Stored at storageRef:images/a.png', 'Stored at /api/media/images/a.png'],
    ['**Stored at storageRef:images/a.png**', 'Stored at /api/media/images/a.png'],
    ['`storageRef:images/a.png`', '/api/media/images/a.png'],
    ['```text\nstorageRef:images/a.png\n```', '/api/media/images/a.png'],
  ])(
    'normalizes parsed Markdown display text without rewriting destinations: %j',
    (text, expected) => {
      const { container } = renderCell({ text }, { maxTextLength: 10000 });
      expect(container).toHaveTextContent(expected);
      expect(container.textContent).not.toContain('storageRef:');
      expect(container.textContent).not.toContain('promptfoo://blob/');
    },
  );

  it('normalizes a Markdown link label while rejecting its complete unsafe destination', () => {
    const hash = 'a'.repeat(64);
    renderCell(
      { text: `[See promptfoo://blob/${hash}.](storageRef:video/a'/../../../eval/private)` },
      { maxTextLength: 10000 },
    );
    const label = screen.getByText(`See /api/blobs/${hash}.`);
    expect(label.closest('a[href]')).toBeNull();
    label.click();
    expect(window.location.pathname).toBe('/');
  });

  it('normalizes media references in plain text with Markdown disabled', () => {
    settings.setState({ renderMarkdown: false });
    renderCell({ text: 'Stored at storageRef:image/example.png' }, { maxTextLength: 10000 });

    expect(screen.getByText('Stored at /api/media/image/example.png')).toBeInTheDocument();
  });

  it('links absolute media references in prose without nesting links or linking code', () => {
    const base = 'https://api.example.com';
    const ref = 'storageRef:images/a.png';
    const hash = 'a'.repeat(64);
    const original = useApiConfig.getState().apiBaseUrl;
    useApiConfig.setState({ apiBaseUrl: base });
    try {
      const { container } = renderCell(
        { text: `See **${ref}** and promptfoo://blob/${hash}. [**${ref}**](/help) \`${ref}\`` },
        { maxTextLength: 10000 },
      );
      expect(
        Array.from(container.querySelectorAll('a[href]'), (link) => link.getAttribute('href')),
      ).toEqual([`${base}/api/media/images/a.png`, `${base}/api/blobs/${hash}`, '/help']);
      expect(container.querySelector('a a, code a')).toBeNull();
    } finally {
      useApiConfig.setState({ apiBaseUrl: original });
    }
  });

  it('normalizes image alternative text without changing destination validation', () => {
    renderCell(
      { text: "![Stored at storageRef:images/a.png](storageRef:video/a'/../../../eval/private)" },
      { maxTextLength: 10000 },
    );
    const image = screen.getByRole('img', { name: 'Stored at /api/media/images/a.png' });
    expect(image.getAttribute('src') || '').toBe('');
  });

  it.each([
    '[label](storageRef:images/a.png "Stored at storageRef:images/a.png")',
    '[label][storageRef:label]\n\n[storageRef:label]: storageRef:images/a.png "Stored at storageRef:images/a.png"',
  ])('normalizes Markdown titles while preserving reference identifiers: %j', (text) => {
    renderCell({ text }, { maxTextLength: 10000 });
    const link = screen.getByRole('link', { name: 'label' });
    expect(link).toHaveAttribute('href', '/api/media/images/a.png');
    expect(link).toHaveAttribute('title', 'Stored at /api/media/images/a.png');
  });

  it.each([
    "storageRef:video/a'/../../../eval/private",
    'storageRef:video/a"/../../../eval/private',
    'storageRef:video/a`/../../../eval/private',
    'storageRef:video/a(b)/../../../eval/private',
    '<storageRef:video/a /../../../eval/private>',
    '<storageRef:video/a\t/../../../eval/private>',
    `promptfoo://blob/${'a'.repeat(64)}'/../../eval/private`,
    `<promptfoo://blob/${'a'.repeat(64)} /../../eval/private>`,
    'storageRef:video/%252e%252e/../eval/private',
    '/api/media/video/safe.png/../../../eval/private',
    '/api/%2e/blobs/invalid',
    '/api/%6dedia/video/safe.png/../../../eval/private',
    '/api/%256Dedia/video/%zz/../../../eval/private',
    '/%61pi/%62lobs/safe/../../eval/private',
    '/api/MeDiA/video/safe.png/../../../eval/private',
    '/api/media/video/%252e%252e/../../eval/private',
    `/api/blobs/${'a'.repeat(64)}/../../eval/private`,
  ])('rejects the complete parsed Markdown media destination: %j', (destination) => {
    const { container } = renderCell(
      { text: `![media](${destination})` },
      { maxTextLength: 10000 },
    );
    const image = container.querySelector('img[alt="media"]');
    expect(image).not.toBeNull();
    expect(image?.getAttribute('src') || '').toBe('');
  });

  it.each([
    ['storageRef:video/safe.png', '/api/media/video/safe.png'],
    ['<STORAGEREF:video/my image.png>', '/api/media/video/my%20image.png'],
    [`PROMPTFOO://BLOB/${'a'.repeat(64)}`, `/api/blobs/${'a'.repeat(64)}`],
    [`promptfoo://blob/${'A'.repeat(64)}`, `/api/blobs/${'a'.repeat(64)}`],
    [
      `/api/blobs/${'%41'.repeat(64)}/?download=MyFile#Preview`,
      `/api/blobs/${'a'.repeat(64)}/?download=MyFile#Preview`,
    ],
    ['https://example.com/image.png', 'https://example.com/image.png'],
    [
      '/api/media/image/safe.png?download=1#preview',
      '/api/media/image/safe.png?download=1#preview',
    ],
    ['/api/MeDiA/image/my%20image.png', '/api/MeDiA/image/my%20image.png'],
    [`/api/blobs/${'a'.repeat(64)}`, `/api/blobs/${'a'.repeat(64)}`],
    ['/api/output/image/legacy.png', '/api/output/image/legacy.png'],
  ])('renders a complete valid Markdown media destination: %j', (destination, expected) => {
    renderCell({ text: `![media](${destination})` }, { maxTextLength: 10000 });
    expect(screen.getByRole('img', { name: 'media' })).toHaveAttribute('src', expected);
  });

  it('deduplicates a Markdown storage reference containing a space', () => {
    const base = 'https://api.example.com';
    const src = `${base}/api/media/image/my%20image.png`;
    const original = useApiConfig.getState().apiBaseUrl;
    useApiConfig.setState({ apiBaseUrl: base });
    try {
      const { container } = renderCell(
        {
          text: '![Main image](<storageRef:image/my image.png>)',
          images: [{ data: src, mimeType: 'image/png' }],
        },
        { maxTextLength: 10000 },
      );

      expect(
        Array.from(container.querySelectorAll('img'), (image) => image.getAttribute('src')),
      ).toEqual([src]);
    } finally {
      useApiConfig.setState({ apiBaseUrl: original });
    }
  });
});
