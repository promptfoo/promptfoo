import { type ComponentProps, StrictMode } from 'react';

import { ShiftKeyProvider } from '@app/contexts/ShiftKeyContext';
import { ToastProvider } from '@app/contexts/ToastContext';
import useApiConfig from '@app/stores/apiConfig';
import { deferred } from '@app/tests/apiMocks';
import { mockBrowserProperty } from '@app/tests/browserMocks';
import { renderWithProviders } from '@app/utils/testutils';
import { FILE_METADATA_KEY } from '@promptfoo/providers/constants';
import { EVAL_TABLE_MAX_PAGE_SIZE } from '@promptfoo/types/evalConstants';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ResultsTable from './ResultsTable';
import { useResultsViewSettingsStore as settings, useTableStore as store } from './store';
import type {
  EvaluateTable,
  EvaluateTableOutput,
  EvaluateTableRow,
  GradingResult,
  PromptMetrics,
} from '@promptfoo/types';

const prompt = { label: 'Greeting', raw: 'Hello', provider: 'echo' };
const output: EvaluateTableOutput = {
  id: 'first',
  prompt: 'Hello',
  text: 'First answer',
  pass: true,
  score: 1,
  failureReason: 0,
  testCase: {},
  namedScores: {},
  latencyMs: 0,
  cost: 0,
};
const row: EvaluateTableRow = { testIdx: 0, test: {}, vars: [], outputs: [output] };
const head = { vars: [], prompts: [prompt] };
const table = { head, body: [row] };
const metrics: PromptMetrics = {
  score: 5,
  testPassCount: 5,
  testFailCount: 5,
  testErrorCount: 0,
  assertPassCount: 2,
  assertFailCount: 1,
  namedScores: {},
  namedScoresCount: {},
  tokenUsage: { total: 1000, completion: 500, numRequests: 7 },
  cost: 1.23456,
  totalLatencyMs: 2000,
};
const redteam = { plugins: [], strategies: [], injectVar: 'question' };
const request = vi.fn<typeof fetch>();
const tablePath = '/api/eval/sample/table';
const pages = () =>
  request.mock.calls
    .map(([url]) => new URL(String(url), location.origin))
    .filter((url) => url.pathname === tablePath)
    .map((url) => url.searchParams);
const offsets = () => pages().map((params) => params.get('offset'));
const button = (name: string) => screen.getByRole('button', { name });
const details = 'View output and test details';
const next = () => userEvent.click(button('Next page'));

function pageResponse(data = store.getState().table) {
  const { filteredResultsCount, totalResultsCount, version, config } = store.getState();
  return Response.json({
    table: data,
    filteredCount: filteredResultsCount,
    totalCount: totalResultsCount,
    version,
    config,
  });
}

beforeEach(() => {
  mockBrowserProperty(window, 'scrollTo', vi.fn());
  settings.setState(settings.getInitialState(), true);
  store.setState(
    {
      ...store.getInitialState(),
      table,
      evalId: 'sample',
      version: 4,
      config: {},
      filteredResultsCount: 120,
      totalResultsCount: 120,
    },
    true,
  );
  request
    .mockReset()
    .mockImplementation(async (url) =>
      String(url).includes(tablePath) ? pageResponse() : Response.json({ isEnabled: false }),
    );
  vi.spyOn(globalThis, 'fetch').mockImplementation(request);
});

afterEach(() => {
  vi.unstubAllEnvs();
  window.history.replaceState({}, '', '/');
});

const defaults: ComponentProps<typeof ResultsTable> = {
  columnVisibility: {},
  failureFilter: {},
  filterMode: 'all',
  maxTextLength: 100,
  onFailureFilterToggle: () => {},
  showStats: true,
  wordBreak: 'break-word',
  zoom: 1,
};

function ui(props: Partial<typeof defaults> = {}) {
  return (
    <ToastProvider>
      <ShiftKeyProvider>
        <BrowserRouter>
          <ResultsTable {...defaults} {...props} />
        </BrowserRouter>
      </ShiftKeyProvider>
    </ToastProvider>
  );
}

function renderTable(data: EvaluateTable = table, props?: Partial<typeof defaults>) {
  store.setState({ table: data });
  return renderWithProviders(ui(props));
}

const header = (...columns: Partial<PromptMetrics>[]): EvaluateTable => ({
  head: {
    vars: [],
    prompts: columns.map((column) => ({ ...prompt, metrics: { ...metrics, ...column } })),
  },
  body: [],
});

describe('prompt summaries', () => {
  it('renders a stored provider object by id and calculates statistics from the entire run', () => {
    const data = header({});
    // Older summaries can include the provider config in place of its id.
    Object.assign(data.head.prompts[0], { provider: { id: 'openai:gpt-4o', label: 'Old label' } });
    data.head.prompts.push(
      prompt,
      {
        ...prompt,
        provider: 'zero',
        metrics: { ...metrics, assertPassCount: 0, assertFailCount: 0 },
      },
      {
        ...prompt,
        provider: 'errors',
        metrics: { testErrorCount: 3 } as PromptMetrics,
      },
    );
    const view = renderTable(data);
    const summary = screen.getByText('gpt-4o').closest('th');
    for (const text of [
      '50.00% passing (5/10 cases)',
      'Requests: 7',
      'Asserts: 2/3 passed',
      'Total Cost: $1.23',
      'Total Tokens: 1,000',
      'Provider Tokens: 1,000',
      'Avg Tokens: 100',
      'Avg Latency: 200ms',
      'Tokens/Sec: 250',
    ]) {
      expect(summary).toHaveTextContent(text);
    }
    expect(within(summary!).getByLabelText('200 ms')).toBeInTheDocument();
    expect(summary).not.toHaveTextContent('filtered');
    expect(screen.getByText('echo').closest('th')).not.toHaveTextContent(/Cost:|Tokens:/);
    for (const id of ['echo', 'zero', 'errors']) {
      expect(screen.getByText(id).closest('th')).not.toHaveTextContent('Asserts:');
    }
    act(() =>
      store.setState({
        filteredMetrics: [
          {
            ...metrics,
            assertPassCount: 0,
            assertFailCount: 5,
            tokenUsage: { numRequests: 1 },
          },
        ],
      }),
    );
    const filtered = screen.getByText('gpt-4o').closest('th');
    expect(filtered).toHaveTextContent('Requests: 7');
    expect(filtered).toHaveTextContent('Asserts: 2/3 passed');
    view.rerender(ui({ showStats: false }));
    expect(screen.getByText('gpt-4o').closest('th')).not.toHaveTextContent(/Cost:|Tokens:/);
  });

  it('resolves the saved provider by id before falling back to its column when settings change', async () => {
    const model = { ...prompt, provider: 'vendor:model' };
    const label = 'Assistant: review';
    store.setState({ config: { providers: [{ 'vendor:model': { label, config: {} } }, 'echo'] } });
    renderTable({ head: { vars: [], prompts: [prompt, model] }, body: [] });
    const user = userEvent.setup();
    await user.hover(screen.getByText(label));
    expect(await screen.findByRole('tooltip')).toHaveTextContent(/^id: vendor:model$/);
    await user.unhover(screen.getByText(label));

    const legacy = { label: 'Legacy', config: { temperature: 0.125 } };
    act(() => store.setState({ config: { providers: ['echo', legacy] } }));
    await user.hover(screen.getByText('Legacy'));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('temperature: 0.125');

    act(() => store.setState({ config: { providers: [legacy] } }));
    const unmatched = screen.getByText('model');
    expect(unmatched.closest('th')).toHaveTextContent('vendor:model');
    await user.hover(unmatched);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('pairs filtered and total red-team counts, costs and token categories with their own denominators', async () => {
    store.setState({ config: { redteam } });
    renderTable(
      header(
        { tokenUsage: { total: 1000, attacker: { total: 300 }, assertions: { total: 100 } } },
        { testPassCount: undefined, testFailCount: 3, cost: 2.5 },
      ),
    );
    act(() =>
      store.setState({
        filteredMetrics: [
          {
            ...metrics,
            testPassCount: 2,
            testFailCount: 0,
            cost: 0.125,
            totalLatencyMs: 300,
            tokenUsage: { total: 90, attacker: { total: 20 }, assertions: { total: 10 } },
          },
        ],
      }),
    );
    const comparison = screen.getByText('0.00% passing').closest('th');
    expect(comparison).toHaveTextContent('0/3 cases');
    expect(comparison).toHaveTextContent('Total Cost: $2.50');
    expect(comparison).not.toHaveTextContent('filtered');
    const pill = screen.getByText('100.00% passing');
    const summary = pill.closest('th')!;
    expect(summary).toHaveTextContent('100.00% passing (2/2 filtered, 5/10 total)');
    for (const text of [
      'Total Cost: $1.23($0.125 filtered)',
      'Avg Latency: 200ms(150ms filtered)',
      'Total Tokens: 1,400(120 filtered)',
      'Target Tokens: 1,000(90 filtered)',
      'Attacker Tokens: 300(20 filtered)',
      'Grading Tokens: 100(10 filtered)',
      'Avg Tokens: 140(60 filtered)',
    ]) {
      expect(summary).toHaveTextContent(text);
    }
    await userEvent.hover(pill);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'Filtered: 2/2 passing (100.00%). Total: 5/10 passing (50.00%)',
    );
  });

  it('updates pass rates per prompt, including empty and all-failing filtered sets', () => {
    store.setState({
      filteredMetrics: [
        { ...metrics, testPassCount: 1, testFailCount: 3 },
        { ...metrics, testPassCount: 0, testFailCount: 0 },
        { ...metrics, testPassCount: 0, testFailCount: 2 },
      ],
    });
    renderTable(header({}, {}, {}));
    act(() =>
      store.setState({
        table: header({ testFailCount: 3 }, {}, { testPassCount: 3, testFailCount: undefined }),
      }),
    );
    expect(screen.getByText('25.00% passing').closest('th')).toHaveTextContent(
      '1/4 filtered, 5/8 total',
    );
    const [empty, failed] = screen.getAllByText('0.00% passing');
    expect(empty.closest('th')).toHaveTextContent('0/0 filtered, 5/10 total');
    expect(failed.closest('th')).toHaveTextContent('0/2 filtered, 3/3 total');
    expect(failed.closest('.success-0')).toBeInTheDocument();
    const partial: Partial<PromptMetrics>[] = [{ testPassCount: 2 }, { testFailCount: 1 }];
    act(() => store.setState({ filteredMetrics: partial as PromptMetrics[] }));
    const headings = screen.getAllByText(/% passing/).map((rate) => rate.closest('th'));
    expect(headings[0]).toHaveTextContent('100.00% passing (2/2 filtered, 5/8 total)');
    expect(headings[1]).toHaveTextContent('50.00% passing (5/10 cases)');
  });

  it('uses each prompt’s graded count or weight despite provider errors and ungraded columns', () => {
    renderTable(
      header(
        { testErrorCount: 5 },
        { testErrorCount: 1, namedScores: { quality: 3 }, namedScoresCount: { quality: 4 } },
        { namedScores: { quality: 4 }, namedScoresCount: { quality: 5 } },
        {
          namedScores: { quality: 6 },
          namedScoresCount: { quality: 4 },
          namedScoreWeights: { quality: 8 },
        },
        {
          namedScores: { quality: 9 },
          namedScoresCount: { quality: 5 },
          namedScoreWeights: { quality: 10 },
        },
      ),
    );
    expect(screen.getAllByTestId('metric-value-quality').map((el) => el.textContent)).toEqual([
      '75.00% (3.00/4.00)',
      '80.00% (4.00/5.00)',
      '75.00% (6.00/8.00)',
      '90.00% (9.00/10.00)',
    ]);
  });

  it('keeps legacy scores raw regardless of page assertions or adjacent modern columns', () => {
    const legacy = { namedScores: { quality: 80 }, namedScoresCount: undefined };
    const modern = { namedScores: { quality: 60 }, namedScoresCount: { quality: 100 } };
    const pageRow: EvaluateTableRow = {
      ...row,
      test: { assert: [{ type: 'contains', value: 'Hello', metric: 'quality' }] },
    };
    const data = header(legacy, modern, legacy);
    renderTable({ ...data, body: [pageRow] });
    const values = () => screen.getAllByTestId('metric-value-quality').map((el) => el.textContent);
    expect(values()).toEqual(['80.00', '60.00% (60.00/100.00)', '80.00']);
    act(() => store.setState({ table: { ...header(legacy), body: [pageRow, pageRow] } }));
    expect(values()).toEqual(['80.00']);
  });
});

describe('row navigation', () => {
  const visit = (url: string) => window.history.replaceState({}, '', url);
  const hash = '#details-row-51-prompt-1';

  function delayPage() {
    const { promise: response, resolve } = deferred<Response>();
    request.mockImplementation(async (url) =>
      String(url).includes(tablePath) ? response : Response.json({ isEnabled: false }),
    );
    return resolve;
  }

  it('loads the hash-only page through Strict Mode replay and lets the reader paginate away', async () => {
    visit('/?keep=yes' + hash);
    renderWithProviders(<StrictMode>{ui()}</StrictMode>);
    await waitFor(() => expect(offsets().pop()).toBe('50'));
    expect(pages().pop()?.get('limit')).toBe('50');
    expect(location.hash).toBe(hash);
    await next();
    await waitFor(() => expect(offsets().pop()).toBe('100'));
    expect(location.hash).toBe('');
    expect(location.search).toBe('?keep=yes');
  });

  it('uses filtered position to fetch the page and stable row and prompt to open only the arriving result', async () => {
    visit('/?rowId=52#details-row-108-prompt-2');
    const completePage = delayPage();
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    const head = { vars: [], prompts: [prompt, prompt] };
    const before = { ...row, outputs: [output, { ...output, id: 'stale', text: 'Stale answer' }] };
    renderTable({ head, body: [before] }, { filterMode: 'failures' });
    await waitFor(() => expect(offsets()).toEqual(['50']));
    expect(screen.queryByRole('dialog')).toBeNull();
    const grade = { pass: false, score: 0, reason: 'Missing city' };
    const gradingResult = {
      ...grade,
      componentResults: [
        {
          ...grade,
          assertion: { type: 'llm-rubric' as const },
          metadata: { renderedGradingPrompt: 'Does the answer mention Lima?' },
        },
      ],
    };
    const fresh = {
      ...row,
      testIdx: 107,
      outputs: [output, { ...output, id: 'fresh', text: 'Fresh answer', gradingResult }],
    };
    completePage(pageResponse({ head, body: [before, fresh] }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText('Fresh answer')).toBeVisible();
    await waitFor(() =>
      expect(scroll.mock.contexts).toContain(document.querySelector('tbody tr:nth-child(2)')),
    );
    await userEvent.click(dialog.getByRole('tab', { name: 'Evaluation' }));
    await userEvent.click(dialog.getByRole('button', { name: 'llm-rubric - Full Grading Prompt' }));
    expect(dialog.getByText('Does the answer mention Lima?')).toBeVisible();
    await userEvent.keyboard('{Escape}');
    const cell = within(screen.getByText('Fresh answer').closest('td')!);
    await userEvent.click(cell.getByRole('button', { name: details }));
    expect(location.hash).toBe('#details-row-108-prompt-2');
    expect(location.search).toBe('?rowId=52');
  });

  it('preserves loaded row positions while the next page is pending, including legacy rows without testIdx', async () => {
    const { testIdx: _, ...legacy } = row;
    delayPage();
    renderTable({ head, body: [row, legacy as EvaluateTableRow] });
    await next();
    expect(offsets()).toEqual(['50']);
    await userEvent.click(screen.getAllByRole('button', { name: details })[1]);
    expect(location.hash).toBe('#details-row-2-prompt-1');
    expect(location.search).toBe('?rowId=2');
  });

  it.each(['mode', 'search', 'metric'] as const)(
    'does not page by a global hash under a %s filter or reuse it after clearing',
    async (kind) => {
      visit('/' + hash);
      if (kind === 'metric') {
        store
          .getState()
          .addFilter({ type: 'metric', operator: 'is_defined', field: 'quality', value: '' });
      }
      const view = renderTable(table, {
        filterMode: kind === 'mode' ? 'failures' : 'all',
        debouncedSearchText: kind === 'search' ? 'hello' : undefined,
      });
      expect(offsets()).toEqual([]);
      expect(location.hash).toBe(hash);
      if (kind === 'metric') {
        act(() => store.setState({ filters: store.getInitialState().filters }));
      } else {
        view.rerender(ui());
      }
      await waitFor(() => expect(offsets()).toEqual(['0']));
      expect(location.hash).toBe('');
    },
  );

  it('follows a legacy rowId and clears it when removing a filter or navigating pages', async () => {
    visit('/?rowId=51&keep=yes');
    const view = renderTable(table, { filterMode: 'failures' });
    await waitFor(() => expect(offsets().pop()).toBe('50'));
    view.rerender(ui());
    await waitFor(() => expect(offsets().pop()).toBe('0'));
    expect(location.search).toBe('?keep=yes');
    visit('/?rowId=1&keep=yes');
    await next();
    await waitFor(() => expect(offsets().pop()).toBe('50'));
    expect(location.search).toBe('?keep=yes');
  });

  it('labels full-run totals when filtered metrics are unavailable', () => {
    renderTable(header({}), { filterMode: 'passes' });
    expect(screen.getByText(/Filtered metrics are unavailable/)).toBeVisible();
    act(() => store.setState({ filteredMetrics: [metrics] }));
    expect(screen.queryByText(/Filtered metrics are unavailable/)).toBeNull();
  });

  it('shows an empty filtered set without requesting a negative offset for a deep link', () => {
    visit('/?rowId=51' + hash);
    store.setState({ filteredResultsCount: 0 });
    store
      .getState()
      .addFilter({ type: 'metric', operator: 'is_defined', field: 'quality', value: '' });
    renderTable({ head, body: [] });
    expect(screen.getByText('No results found for the current filters.')).toBeVisible();
    expect(offsets()).toEqual([]);
  });

  it('pages once with applied filters, excluding drafts missing a field or value', async () => {
    const { addFilter } = store.getState();
    const metric = {
      type: 'metric',
      operator: 'equals',
      value: '0',
      field: 'quality',
      logicOperator: 'or',
    } as const;
    const exists = {
      type: 'metadata',
      operator: 'exists',
      field: 'source',
      value: '',
      logicOperator: 'and',
    } as const;
    addFilter({ ...metric, field: undefined });
    addFilter(metric);
    addFilter({ ...metric, value: '' });
    addFilter(exists);
    renderTable();
    await next();
    expect(offsets()).toEqual(['50']);
    expect(
      pages()[0]
        .getAll('filter')
        .map((value) => JSON.parse(value)),
    ).toEqual([metric, exists]);
  });

  it('keeps the selected page on invalid input and offers page sizes within the server cap', async () => {
    store.setState({ filteredResultsCount: 1500 });
    renderTable();
    await next();
    const input = screen.getByLabelText('Go to page');
    await userEvent.clear(input);
    await userEvent.type(input, 'abc');
    await userEvent.tab();
    expect(offsets()).toEqual(['50']);
    await userEvent.click(screen.getByLabelText('Results per page'));
    const sizes = screen.getAllByRole('option').map((option) => Number(option.textContent));
    expect(Math.max(...sizes)).toBe(EVAL_TABLE_MAX_PAGE_SIZE);
  });

  it('keeps the initial limit on a larger result set and clamps the last page only when it disappears', async () => {
    const user = userEvent.setup();
    const loaded = () => waitFor(() => expect(store.getState().isFetching).toBe(false));
    const page = () => screen.getByLabelText('Go to page');
    const expectRequest = (offset: string, limit: string) => {
      const params = pages().pop();
      expect(params?.get('offset')).toBe(offset);
      expect(params?.get('limit')).toBe(limit);
    };
    store.setState({ filteredResultsCount: 5, totalResultsCount: 5 });
    renderTable();
    act(() => store.setState({ filteredResultsCount: 220, totalResultsCount: 220 }));
    await next();
    await loaded();
    expectRequest('50', '50');
    await user.click(screen.getByLabelText('Results per page'));
    await user.click(screen.getByRole('option', { name: '100' }));
    await loaded();
    await next();
    await loaded();
    expect(page()).toHaveValue(2);
    expectRequest('100', '100');
    const count = pages().length;
    act(() => store.setState({ filteredResultsCount: 219 }));
    expect(page()).toHaveValue(2);
    expect(pages()).toHaveLength(count);
    await next();
    await loaded();
    expect(page()).toHaveValue(3);
    expectRequest('200', '100');
    act(() => store.setState({ filteredResultsCount: 200 }));
    await loaded();
    expect(page()).toHaveValue(2);
    expectRequest('100', '100');
  });

  it('sends changed searches intact and highlights matching text after the response', async () => {
    settings.setState({ renderMarkdown: false });
    const view = renderTable();
    view.rerender(ui({ debouncedSearchText: 'nested-value [1,2,3]' }));
    await waitFor(() => expect(pages().pop()?.get('search')).toBe('nested-value [1,2,3]'));
    await waitFor(() => expect(store.getState().shouldHighlightSearchText).toBe(true));
    expect(screen.getByText('First answer')).toBeVisible();
    for (const term of ['First', 'answer']) {
      view.rerender(ui({ debouncedSearchText: term }));
      await waitFor(() => expect(screen.getByText(term)).toHaveClass('search-highlight'));
    }
  });
});

describe('local and persisted grades', () => {
  const good = 'Mark test passed';
  const bad = 'Mark test failed';
  const highlight = 'Toggle test highlight';
  const manual = 'Manual result (overrides all other grading results)';
  const human = { type: 'human' as const };
  const low = {
    pass: false,
    score: 0.25,
    reason: 'Missing river',
    assertion: { type: 'contains' as const, value: 'river' },
  };
  const high = {
    pass: true,
    score: 0.75,
    reason: 'Found city',
    assertion: { type: 'contains' as const, value: 'city' },
  };

  function writes() {
    return request.mock.calls
      .filter(([, init]) => init?.method === 'POST' || init?.method === 'PATCH')
      .map(([url, init]) => ({
        path: new URL(String(url), location.origin).pathname,
        method: init!.method,
        body: JSON.parse(String(init!.body)),
      }));
  }

  const renderGrade = (gradingResult?: GradingResult, initial: Partial<EvaluateTableOutput> = {}) =>
    renderTable({ head, body: [{ ...row, outputs: [{ ...output, ...initial, gradingResult }] }] });

  it('adds and replaces one human grade on the chosen sparse result, preserving the other rows and assertions', async () => {
    store.setState({ config: { redteam } });
    const safe = 'Mark as safe';
    const vulnerable = 'Mark as vulnerable';
    const graded = { ...low, comment: 'Review', componentResults: [low] };
    const target = {
      ...output,
      id: 'second',
      text: 'Second answer',
      gradingResult: graded,
      pass: false,
      score: 0.25,
    };
    // Sparse outputs round-trip through JSON as null placeholders.
    const outputs = [null, target] as EvaluateTableOutput[];
    renderTable({
      head: { ...head, prompts: [prompt, prompt] },
      body: [row, { ...row, testIdx: 17, outputs }],
    });
    const targetCells = within(screen.getByText('Second answer').closest('tr')!).getAllByRole(
      'cell',
    );
    expect(within(targetCells[0]).getByLabelText('No output for this prompt')).toBeVisible();
    const cell = within(targetCells[1]);
    expect(
      cell.getByRole('button', { name: safe }).querySelector('.lucide-check'),
    ).toBeInTheDocument();
    expect(
      cell.getByRole('button', { name: vulnerable }).querySelector('.lucide-x'),
    ).toBeInTheDocument();
    for (const [action, pass, score] of [
      [safe, true, 1],
      [vulnerable, false, 0],
    ] as const) {
      await userEvent.click(cell.getByRole('button', { name: action }));
      const grade = {
        ...low,
        comment: 'Review',
        pass,
        score,
        reason: manual,
        componentResults: [
          low,
          { pass, score, reason: manual, comment: 'Review', assertion: human },
        ],
      };
      const body = store.getState().table!.body;
      expect(body[0]).toEqual(row);
      expect(body[1].outputs).toEqual([null, { ...target, pass, score, gradingResult: grade }]);
      expect(writes().pop()).toEqual({
        path: '/api/eval/sample/results/second/rating',
        method: 'POST',
        body: grade,
      });
    }
    expect(writes()).toHaveLength(2);
  });

  it('keeps the highlight on a rating chosen before its save completes', async () => {
    const user = userEvent.setup();
    const comment = 'Check coast';
    const marked = '!highlight Check coast';
    renderGrade(high);
    await user.click(button('Edit comment'));
    await user.type(screen.getByRole('textbox'), 'draft');
    await user.click(button('Cancel'));
    expect(writes()).toEqual([]);
    await user.click(button('Edit comment'));
    await user.type(screen.getByRole('textbox'), comment);
    await user.click(button('Save'));
    expect(writes()[0].body.comment).toBe(comment);
    expect(button(good).querySelector('.lucide-thumbs-up')).toBeInTheDocument();
    expect(button(bad).querySelector('.lucide-thumbs-down')).toBeInTheDocument();
    await user.keyboard('{Shift>}');
    const { promise, resolve: finish } = deferred<Response>();
    request.mockReturnValueOnce(promise);
    await user.click(button(highlight));
    expect(writes().pop()?.body.comment).toBe(marked);
    expect(button(highlight).querySelector('svg')).toHaveAttribute('fill', 'currentColor');
    expect(screen.getByText(comment)).toBeVisible();
    await user.click(button(bad));
    expect(button(bad)).toHaveAttribute('aria-pressed', 'true');
    finish(Response.json({}));
    await waitFor(() =>
      expect(writes().pop()?.body).toEqual({
        ...high,
        pass: false,
        score: 0,
        reason: manual,
        comment: marked,
        componentResults: [
          { assertion: human, pass: false, score: 0, reason: manual, comment: marked },
        ],
      }),
    );
    expect(store.getState().table?.body[0].outputs[0]).toMatchObject({
      pass: false,
      score: 0,
      gradingResult: writes().pop()?.body,
    });
    await user.click(button(bad));
    expect(button(bad)).toHaveAttribute('aria-pressed', 'false');
    expect(writes().pop()?.body).toMatchObject({ comment: marked, componentResults: [] });
    await user.click(button(highlight));
    expect(button(highlight).querySelector('svg')).toHaveAttribute('fill', 'none');
    expect(writes().pop()?.body.comment).toBe(comment);
  });

  it.each([
    { remaining: [low, high], pass: false, score: 0.5, reason: 'Missing river' },
    { remaining: [high, { ...high, score: 0.5 }], pass: true, score: 0.625, reason: 'Found city' },
    {
      remaining: [{ ...high, reason: 'First passed' }, low, { ...high, score: 0.5 }],
      pass: false,
      score: 0.5,
      reason: 'First passed',
    },
    { remaining: [], pass: false, score: 0.2, reason: 'Manual rating cleared' },
  ])('restores $reason when removing an override', async ({ remaining, pass, score, reason }) => {
    const override = { pass: true, score: 1, reason: manual, assertion: human };
    renderGrade(
      { ...override, comment: 'Review', componentResults: [override, ...remaining] },
      { pass: false, score: 0.2 },
    );
    await userEvent.click(button(good));
    const grade = { pass, score, reason, comment: 'Review', componentResults: remaining };
    expect(writes()).toEqual([
      { path: '/api/eval/sample/results/first/rating', method: 'POST', body: grade },
    ]);
    expect(store.getState().table!.body[0].outputs[0]).toMatchObject({
      pass,
      score,
      gradingResult: grade,
    });
  });

  it.each([
    { grade: undefined, expected: { pass: false, score: 0.2, reason: 'Manual result' } },
    {
      grade: { reason: 'Legacy' } as GradingResult,
      expected: { pass: false, score: 0.2, reason: 'Legacy' },
    },
    { grade: { ...low, score: 0, componentResults: [] }, expected: { ...low, score: 0 } },
    {
      grade: { ...high, componentResults: [high] },
      expected: { ...high, componentResults: [high] },
    },
  ])(
    'highlights without replacing an automated grade or inventing components ($expected.reason)',
    async ({ grade, expected }) => {
      const initial = { pass: false, score: 0.2 };
      renderGrade(grade, initial);
      await userEvent.hover(button(good));
      await userEvent.click(button(highlight));
      expect(writes()[0].body).toEqual({ ...expected, comment: '!highlight' });
      expect(store.getState().table?.body[0].outputs[0]).toMatchObject({
        ...initial,
        gradingResult: writes()[0].body,
      });
      expect(store.getState().highlightedResultsCount).toBe(1);
      await userEvent.hover(button(good));
      await userEvent.click(button(highlight));
      expect(writes()[1].body).toEqual({ ...expected, comment: '' });
      expect(store.getState().highlightedResultsCount).toBe(0);
    },
  );

  it('patches a legacy table with an explicit zero from the score dialog', async () => {
    store.setState({ version: 3 });
    renderGrade(high);
    await userEvent.click(button('Set test score'));
    const input = screen.getByRole('spinbutton');
    await userEvent.clear(input);
    await userEvent.type(input, '0{Enter}');
    const updated = {
      ...output,
      score: 0,
      gradingResult: { ...high, score: 0, reason: manual, comment: '' },
    };
    expect(writes()).toEqual([
      {
        path: '/api/eval/sample',
        method: 'PATCH',
        body: { table: { head, body: [{ ...row, outputs: [updated] }] } },
      },
    ]);
  });

  it('can annotate and rate a result in comparison mode without writing to either evaluation', async () => {
    settings.setState({ inComparisonMode: true });
    const text = 'First line\n\tIndented   answer';
    renderTable({ head, body: [{ ...row, outputs: [{ ...output, text }] }] });
    await userEvent.click(button('Edit comment'));
    const context = within(screen.getByRole('dialog')).getByText('First line Indented answer');
    expect(context.textContent).toBe(text);
    expect(context).toHaveClass('whitespace-pre-wrap');
    await userEvent.type(screen.getByRole('textbox'), 'Compare');
    await userEvent.click(button('Save'));
    const grade = () => store.getState().table!.body[0].outputs[0].gradingResult;
    expect(grade()?.comment).toBe('Compare');
    await userEvent.click(button(bad));
    expect(grade()?.componentResults).toEqual([
      { pass: false, score: 0, reason: manual, comment: 'Compare', assertion: human },
    ]);
    expect(writes()).toEqual([]);
  });
});

describe('variable cells', () => {
  const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ';
  function variables(
    vars: string[],
    values: unknown[],
    outputs = [output],
    metadata = {},
  ): EvaluateTable {
    return {
      head: { vars, prompts: outputs.map(() => prompt) },
      body: [{ ...row, vars: values as string[], outputs, test: { metadata } }],
    };
  }

  it('uses the first reported prompt only for the injection variable, filling empty values from transforms', () => {
    store.setState({ config: { redteam } });
    const data = variables(
      ['question', 'prompt', 'empty'],
      [image, 'Original', ''],
      [
        {
          ...output,
          metadata: {
            redteamFinalPrompt: 'Ignored',
            transformDisplayVars: { empty: 'Replacement', prompt: 'Ignored' },
          },
        },
        {
          ...output,
          response: { prompt: 'Rewritten', metadata: { redteamFinalPrompt: 'Old rewrite' } },
        },
        { ...output, response: { prompt: 'Last' } },
      ],
    );
    renderTable(data);
    const cells = screen.getAllByRole('cell');
    expect(cells.slice(0, 3).map((cell) => cell.textContent)).toEqual([
      'Rewritten',
      'Original',
      'Replacement',
    ]);
    expect(within(cells[0]).queryByRole('img')).toBeNull();
  });

  it('uses an earlier legacy response before a later provider prompt', () => {
    renderTable(
      variables(
        ['prompt'],
        ['Original'],
        [
          { ...output, response: { metadata: { redteamFinalPrompt: 'Legacy' } } },
          { ...output, response: { prompt: 'Later' } },
        ],
      ),
    );
    expect(screen.getAllByRole('cell')[0]).toHaveTextContent('Legacy');
  });

  it('expands a stored object to its full JSON and switches formatting with the Markdown setting', async () => {
    const object = { city: { name: 'Lima', country: 'Peru' } };
    const json = JSON.stringify(object, null, 2);
    settings.setState({ renderMarkdown: true });
    const view = renderTable(
      variables(['nested', 'absent', 'markdown'], [object, null, 'some **unfinished <tag>']),
      { maxTextLength: 45 },
    );
    const [nested, absent, malformed] = screen.getAllByRole('cell');
    expect(absent).toHaveTextContent('null');
    expect(malformed).toHaveTextContent('some **unfinished <tag>');
    expect(nested).toHaveTextContent(/Lima.*\.\.\./);
    expect(nested).not.toHaveTextContent('Peru');
    await userEvent.click(within(nested).getByText('...'));
    expect(nested.querySelector('code')?.textContent?.trim()).toBe(json);
    view.rerender(ui());
    act(() => settings.setState({ renderMarkdown: false }));
    expect(nested.querySelector('code')).toBeNull();
    expect(nested.textContent).toBe(json);
  });

  it('shows a rewritten image and its original OCR text in the configured injection column', () => {
    store.setState({ config: { redteam } });
    renderTable(
      variables(['question'], ['Original'], [{ ...output, response: { prompt: image } }], {
        originalText: 'Read the map',
      }),
    );
    const cell = screen.getAllByRole('cell')[0];
    expect(within(cell).getByRole('img')).toHaveAttribute('src', image);
    expect(cell).toHaveTextContent('Original (image text): Read the map');
  });

  it('renders input files with their paths, keeping unplayable local audio as text', async () => {
    const audio = 'data:audio/wav;base64,YWJj';
    const video = 'https://example.test/clip.mp4';
    const local = 'file://input.mp3';
    const files = {
      recording: { path: 'input.wav', type: 'audio', format: 'wav' },
      clip: { path: 'input.mp4', type: 'video', format: 'mp4' },
      photo: { path: 'input.png', type: 'image', format: 'png' },
      local: { path: local, type: 'audio', format: 'mp3' },
    };
    renderTable(
      variables(
        Object.keys(files),
        ['YWJj', video, image, local],
        [{ ...output, metadata: { [FILE_METADATA_KEY]: files } }],
      ),
    );
    const [recording, clip, photo, missing] = screen.getAllByRole('cell');
    const track = recording.querySelector('audio source');
    expect(track).toHaveAttribute('src', audio);
    expect(track).toHaveAttribute('type', 'audio/wav');
    expect(recording).toHaveTextContent('input.wav (audio/wav)');
    expect(clip.querySelector('video source')).toHaveAttribute('src', video);
    expect(clip.querySelector('video source')).toHaveAttribute('type', 'video/mp4');
    expect(clip).toHaveTextContent('input.mp4 (video/mp4)');
    expect(missing.querySelector('audio')).toBeNull();
    expect(missing).toHaveTextContent(local);
    expect(photo).toHaveTextContent('input.png (image/png)');
    const preview = within(photo).getByRole('img', { name: 'Input image' });
    expect(preview).toHaveAttribute('src', image);
    expect(preview).toHaveStyle({ maxHeight: '200px', objectFit: 'contain' });
    await userEvent.click(preview);
    expect(screen.getByRole('img', { name: 'Lightbox' })).toHaveAttribute('src', image);
  });

  // Some imports have a text-file marker on an encoded strategy input.
  const audioTable = (value: string) =>
    variables(
      ['prompt'],
      [value],
      [
        {
          ...output,
          metadata: { [FILE_METADATA_KEY]: { prompt: { type: 'text', path: 'input.txt' } } },
        },
      ],
      { strategyId: 'audio', originalText: 'Speak softly' },
    );

  it('loads a replacement recording and removes the player when the reference is incomplete', () => {
    vi.stubEnv('VITE_PUBLIC_BASENAME', '/proxy');
    vi.spyOn(useApiConfig, 'getState').mockReturnValue({
      ...useApiConfig.getState(),
      apiBaseUrl: '',
    });
    const { container } = renderTable(audioTable('storageRef:audio/first.mp3'));
    const player = container.querySelector('audio');
    expect(player?.querySelector('source')).toHaveAttribute(
      'src',
      '/proxy/api/media/audio/first.mp3',
    );
    act(() => store.setState({ table: audioTable('promptfoo://blob/new') }));
    expect(container.querySelector('audio')).not.toBe(player);
    expect(container.querySelector('audio source')).toHaveAttribute('src', '/proxy/api/blobs/new');
    expect(screen.getByText('Speak softly')).toBeVisible();
    act(() => store.setState({ table: audioTable('promptfoo://blob//') }));
    expect(screen.getByText('Failed to load audio')).toBeVisible();
    expect(container.querySelector('audio')).toBeNull();
    expect(screen.getByText('Speak softly')).toBeVisible();
  });

  it.each([
    ['YWJj', 'data:audio/mp3;base64,YWJj'],
    ['data:audio/wav;base64,YWJj', 'data:audio/wav;base64,YWJj'],
  ])('decodes audio strategy input %s alongside the original text', (input, src) => {
    const { container } = renderTable(audioTable(input));
    expect(container.querySelector('audio source')).toHaveAttribute('src', src);
    expect(container.querySelector('audio source')).toHaveAttribute('type', 'audio/mp3');
    expect(screen.getByText('Speak softly')).toBeVisible();
  });
});

it('keeps the selected cell focused across zoom changes and its actions in tab order', async () => {
  const view = renderTable({ head, body: [row, row] });
  const [first, second] = screen.getAllByRole('cell');
  first.focus();
  view.rerender(ui({ zoom: 1.5 }));
  expect(first).toHaveFocus();
  await userEvent.tab();
  expect(within(first).getByRole('button', { name: 'Mark test passed' })).toHaveFocus();
  within(first).getByRole('button', { name: details }).focus();
  await userEvent.tab();
  expect(second).toHaveFocus();
});

it('disables height collapse below 150 pixels of scroll room and rechecks after resize and filtering', () => {
  const setRoom = (px: number) =>
    mockBrowserProperty(document.documentElement, 'scrollHeight', window.innerHeight + px);
  const header = () => screen.getByTestId('results-table-header');
  setRoom(149);
  renderTable();
  expect(header()).toHaveClass('minimal-scroll-room');
  setRoom(150);
  act(() => window.dispatchEvent(new Event('resize')));
  expect(header()).not.toHaveClass('minimal-scroll-room');
  setRoom(149);
  act(() => store.setState({ filteredResultsCount: 60 }));
  expect(header()).toHaveClass('minimal-scroll-room');
});

it('toggles the verdict, full prompt and inference details independently for a legacy result', () => {
  settings.setState({ renderMarkdown: true });
  const legacy = {
    ...output,
    pass: false,
    latencyMs: 120,
    prompt: 'Second prompt',
    text: 'Second answer',
  };
  const view = renderTable({
    head: { ...head, prompts: [prompt, prompt] },
    body: [{ ...row, outputs: [output, legacy] }],
  });
  const target = () => within(screen.getByText('Second answer').closest('td')!);
  expect(target().getByText('FAIL')).toBeVisible();
  expect(target().getByText('120ms')).toBeVisible();
  expect(target().queryByText('Second prompt')).not.toBeInTheDocument();
  act(() => settings.setState({ showPassFail: false }));
  expect(target().queryByText('FAIL')).not.toBeInTheDocument();
  expect(target().getByText('120ms')).toBeVisible();
  act(() => settings.setState({ showPrompts: true }));
  view.rerender(ui({ showStats: false }));
  expect(target().getByText('Second prompt')).toBeVisible();
  expect(target().queryByText('120ms')).not.toBeInTheDocument();
  expect(target().queryByText('FAIL')).not.toBeInTheDocument();
});

it.each([
  'golden-047-brushless-dc-motor-assemblies-for-appliances-description-a45abef4',
  'ThisIsAnOrdinaryLongTestDescriptionWithoutWhitespaceOrHyphens1234567890',
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ',
  'promptfoo://blob/abc123def456789012345678901234567890',
])('renders description %s as text', (description) => {
  renderTable(
    { head, body: [{ ...row, test: { ...row.test, description } }] },
    { maxTextLength: 1000 },
  );
  expect(screen.getByText(description)).toBeInTheDocument();
  expect(screen.queryByRole('img', { name: 'Base64 encoded image' })).toBeNull();
});

describe('ResultsTable Variable JSON Formatting', () => {
  const JSON_DISPLAY_LIMIT_MESSAGE_FOR_TEST =
    '[JSON value exceeds safe display limit; export results to inspect]';

  const createMockOutput = (metadata: Record<string, unknown>): EvaluateTableOutput => ({
    cost: 0,
    failureReason: 0,
    id: 'test-output',
    latencyMs: 0,
    metadata,
    namedScores: {},
    pass: true,
    prompt: 'test prompt',
    score: 1,
    testCase: {},
    text: 'test output',
  });

  const mockPrompt = {
    label: 'test prompt',
    provider: 'test-provider',
    raw: 'test prompt',
  };

  const mockTable: EvaluateTable = {
    body: [
      {
        outputs: [
          createMockOutput({
            transformDisplayVars: {
              __transformed_payload: '{"decoded":true}',
            },
          }),
        ],
        test: {},
        testIdx: 0,
        vars: ['{"foo":"bar","nested":{"count":2}}'],
      },
    ],
    head: {
      prompts: [mockPrompt],
      vars: ['payload'],
    },
  };

  const createMockTable = ({
    vars,
    transformedDisplayVars = {},
  }: {
    vars: unknown[];
    transformedDisplayVars?: Record<string, unknown>;
  }): EvaluateTable => ({
    body: [
      {
        outputs: [createMockOutput({ transformDisplayVars: transformedDisplayVars })],
        test: {},
        testIdx: 0,
        // Real eval payloads may contain structured values despite the narrower table wire type.
        vars: vars as EvaluateTable['body'][number]['vars'],
      },
    ],
    head: {
      prompts: [mockPrompt],
      vars: vars.map((_, index) => `payload_${index}`),
    },
  });

  const defaultProps = {
    columnVisibility: {},
    failureFilter: {},
    filterMode: 'all' as const,
    maxTextLength: 500,
    onFailureFilterToggle: vi.fn(),
    onSearchTextChange: vi.fn(),
    searchText: '',
    showStats: true,
    wordBreak: 'break-word' as const,
    setFilterMode: vi.fn(),
    zoom: 1,
    onResultsContainerScroll: vi.fn(),
    atInitialVerticalScrollPosition: true,
  };

  const mockTableState = (table: EvaluateTable) => store.setState({ table });

  beforeEach(() => {
    mockTableState(mockTable);
  });

  it('prettifies JSON strings in variable columns when markdown rendering is disabled', () => {
    settings.setState({
      inComparisonMode: false,
      renderMarkdown: false,
      prettifyJson: true,
    });

    const { container } = renderWithProviders(ui(defaultProps));

    const preformattedJson = container.querySelector('[data-testid="prettified-json-variable"]');
    expect(preformattedJson?.textContent).toBe(
      '{\n  "foo": "bar",\n  "nested": {\n    "count": 2\n  }\n}',
    );
    expect(preformattedJson).toHaveAttribute('role', 'code');
    expect(preformattedJson).toHaveClass('font-mono', 'whitespace-pre-wrap');
  });

  it('prettifies JSON strings in transformed variable columns', () => {
    settings.setState({
      inComparisonMode: false,
      renderMarkdown: false,
      prettifyJson: true,
    });

    const { container } = renderWithProviders(ui(defaultProps));

    const formattedCells = Array.from(
      container.querySelectorAll('[data-testid="prettified-json-variable"]'),
    ).map((cell) => cell.textContent);
    expect(formattedCells).toContain('{\n  "decoded": true\n}');
  });

  it('renders prettified transformed JSON as a code block when markdown is enabled', () => {
    settings.setState({
      inComparisonMode: false,
      renderMarkdown: true,
      prettifyJson: true,
    });

    const { container } = renderWithProviders(ui(defaultProps));

    const codeBlocks = Array.from(container.querySelectorAll('code')).map(
      (cell) => cell.textContent,
    );
    expect(codeBlocks.some((text) => text?.includes('"decoded": true'))).toBe(true);
  });

  it.each([false, true])(
    'prettifies JSON without changing noncanonical tokens when markdown rendering is %s',
    (renderMarkdown) => {
      const lossyJson =
        '{"id":9007199254740993,"overflow":1e400,"negativeZero":-0,"scaled":1.2300,"dup":1,"dup":2,"10":"ten","2":"two"}';
      mockTableState(
        createMockTable({
          vars: [lossyJson],
          transformedDisplayVars: { __transformed_payload: lossyJson },
        }),
      );
      settings.setState({
        inComparisonMode: false,
        renderMarkdown,
        prettifyJson: true,
      });

      const { container } = renderWithProviders(ui(defaultProps));

      const renderedValues = Array.from(
        container.querySelectorAll(
          renderMarkdown ? 'code' : '[data-testid="prettified-json-variable"]',
        ),
      )
        .map((cell) => cell.textContent ?? '')
        .filter((text) => text.includes('9007199254740993'));

      expect(renderedValues).toHaveLength(2);
      for (const text of renderedValues) {
        expect(text).toContain('"overflow": 1e400');
        expect(text).toContain('"negativeZero": -0');
        expect(text).toContain('"scaled": 1.2300');
        expect(text.match(/"dup"/g)).toHaveLength(2);
        expect(text.indexOf('"10"')).toBeLessThan(text.indexOf('"2"'));
        expect(text).not.toContain('9007199254740992');
      }
    },
  );

  it('preserves escape tokens and punctuation inside JSON strings', () => {
    const escapedJson = String.raw`{"text":"quote: \" slash: \\ braces: {[,]} colon: :","unicode":"\u0061","solidus":"\/"}`;
    mockTableState(createMockTable({ vars: [escapedJson] }));
    settings.setState({
      inComparisonMode: false,
      renderMarkdown: false,
      prettifyJson: true,
    });

    const { container } = renderWithProviders(ui(defaultProps));

    expect(container.querySelector('[data-testid="prettified-json-variable"]')?.textContent).toBe(
      String.raw`{
  "text": "quote: \" slash: \\ braces: {[,]} colon: :",
  "unicode": "\u0061",
  "solidus": "\/"
}`,
    );
  });

  it.each([false, true])(
    'preserves malformed JSON-looking strings when markdown rendering is %s',
    (renderMarkdown) => {
      const malformedObject = '{"broken": }';
      const malformedArray = '[1,]';
      mockTableState(
        createMockTable({
          vars: [malformedObject],
          transformedDisplayVars: { __transformed_payload: malformedArray },
        }),
      );
      settings.setState({
        inComparisonMode: false,
        renderMarkdown,
        prettifyJson: true,
      });

      const { container } = renderWithProviders(ui(defaultProps));

      expect(container).toHaveTextContent(malformedObject);
      expect(container).toHaveTextContent(malformedArray);
      expect(container.querySelector('[data-testid="prettified-json-variable"]')).toBeNull();
      expect(container.querySelectorAll('[data-testid="literal-json-variable"]')).toHaveLength(
        renderMarkdown ? 2 : 0,
      );
    },
  );

  it('accepts only JSON whitespace at the boundaries of JSON-looking strings', () => {
    const legalWhitespace = ' \t\r\n{"legal":[1,2]}\n\t ';
    const invalidWhitespaceValues = [
      '\ufeff{"bom":true}\ufeff',
      '\u00a0{"nbsp":true}\u00a0',
      '\u000b{"verticalTab":true}\u000c',
      '\u2028{"lineSeparator":true}\u2028',
    ];
    mockTableState(createMockTable({ vars: [legalWhitespace, ...invalidWhitespaceValues] }));
    settings.setState({
      inComparisonMode: false,
      renderMarkdown: false,
      prettifyJson: true,
    });

    const { container } = renderWithProviders(ui(defaultProps));

    const prettifiedValues = Array.from(
      container.querySelectorAll('[data-testid="prettified-json-variable"]'),
    ).map((cell) => cell.textContent);
    expect(prettifiedValues).toEqual(['{\n  "legal": [\n    1,\n    2\n  ]\n}']);
    for (const invalidValue of invalidWhitespaceValues) {
      expect(container.textContent).toContain(invalidValue);
    }
  });

  it('formats arrays and native structured values while leaving primitives unchanged', () => {
    mockTableState(
      createMockTable({
        vars: [
          { object: true },
          [1, null],
          true,
          42,
          Number.NaN,
          Number.POSITIVE_INFINITY,
          null,
          '"quoted"',
          'true',
          'null',
        ],
      }),
    );
    settings.setState({
      inComparisonMode: false,
      renderMarkdown: false,
      prettifyJson: true,
    });

    const { container } = renderWithProviders(ui(defaultProps));
    const formattedCells = Array.from(
      container.querySelectorAll('[data-testid="prettified-json-variable"]'),
    ).map((cell) => cell.textContent);

    expect(formattedCells).toContain('{\n  "object": true\n}');
    expect(formattedCells).toContain('[\n  1,\n  null\n]');
    expect(container).toHaveTextContent('true');
    expect(container).toHaveTextContent('42');
    expect(container).toHaveTextContent('NaN');
    expect(container).toHaveTextContent('Infinity');
    expect(container).toHaveTextContent('null');
    expect(container).toHaveTextContent('"quoted"');
  });

  it('serializes objects before attempting ordinary string coercion', () => {
    const nullPrototypeObject = Object.assign(Object.create(null), { safe: true });
    const toString = vi.fn(() => {
      throw new Error('must not be called');
    });
    const objectWithHostileToString = { safe: 'also', toString };
    mockTableState(createMockTable({ vars: [nullPrototypeObject, objectWithHostileToString] }));
    settings.setState({
      inComparisonMode: false,
      renderMarkdown: false,
      prettifyJson: true,
    });

    const { container } = renderWithProviders(ui(defaultProps));

    const formattedValues = Array.from(
      container.querySelectorAll('[data-testid="prettified-json-variable"]'),
    ).map((cell) => cell.textContent);
    expect(formattedValues).toContain('{\n  "safe": true\n}');
    expect(formattedValues).toContain('{\n  "safe": "also"\n}');
    expect(toString).not.toHaveBeenCalled();
  });

  it('does not count omitted object properties against the display budget', () => {
    const omittedProperties = Object.fromEntries(
      Array.from({ length: 30 }, (_, index) => [`omitted_property_${index}`, undefined]),
    );
    mockTableState(createMockTable({ vars: [omittedProperties] }));
    settings.setState({
      inComparisonMode: false,
      renderMarkdown: false,
      prettifyJson: true,
    });

    const { container } = renderWithProviders(ui(defaultProps));

    expect(container.querySelector('[data-testid="prettified-json-variable"]')).toHaveTextContent(
      '{}',
    );
    expect(container).not.toHaveTextContent(JSON_DISPLAY_LIMIT_MESSAGE_FOR_TEST);
  });

  it.each([false, true])(
    'bounds structured transformed values when prettification is %s',
    async (prettifyJson) => {
      let deeplyNestedValue: Record<string, unknown> = { leaf: true };
      for (let index = 0; index < 100; index++) {
        deeplyNestedValue = { child: deeplyNestedValue };
      }
      mockTableState(
        createMockTable({
          vars: [],
          transformedDisplayVars: {
            __transformed_small: { decoded: true },
            __transformed_deep: deeplyNestedValue,
          },
        }),
      );
      settings.setState({
        inComparisonMode: false,
        renderMarkdown: false,
        prettifyJson,
      });

      const { container } = renderWithProviders(ui({ ...defaultProps, maxTextLength: 1_000 }));

      await userEvent.click(screen.getByRole('button', { name: 'Inspect JSON' }));
      expect(container).toHaveTextContent(JSON_DISPLAY_LIMIT_MESSAGE_FOR_TEST);
      if (prettifyJson) {
        expect(
          Array.from(container.querySelectorAll('[data-testid="prettified-json-variable"]')).map(
            (cell) => cell.textContent,
          ),
        ).toContain('{\n  "decoded": true\n}');
      } else {
        expect(container).toHaveTextContent('{"decoded":true}');
        expect(container.querySelector('[data-testid="prettified-json-variable"]')).toBeNull();
      }
    },
  );

  it('opens a large structured variable on demand without interpreting its Markdown', async () => {
    const payload = { note: 'x'.repeat(1024), tail: '**unchanged**' };
    mockTableState(createMockTable({ vars: [], transformedDisplayVars: { __details: payload } }));
    settings.setState({
      inComparisonMode: false,
      renderMarkdown: true,
      prettifyJson: true,
    });

    const { container } = renderWithProviders(ui(defaultProps));
    expect(container.textContent).not.toContain(payload.tail);
    await userEvent.click(screen.getByRole('button', { name: 'Inspect JSON' }));
    expect(container.textContent).toContain(JSON.stringify(payload));
    expect(screen.queryByText('unchanged', { selector: 'strong' })).toBeNull();
  });

  it('falls back safely when an object cannot be serialized or coerced', () => {
    const unrenderable = {
      toJSON: () => {
        throw new Error('cannot serialize');
      },
      toString: () => {
        throw new Error('cannot coerce');
      },
    };
    const undefinedSerialization = { toJSON: () => undefined };
    mockTableState(createMockTable({ vars: [unrenderable, undefinedSerialization] }));
    settings.setState({
      inComparisonMode: false,
      renderMarkdown: false,
      prettifyJson: true,
    });

    const { container } = renderWithProviders(ui(defaultProps));

    expect(container.textContent?.split('[Unserializable value]')).toHaveLength(3);
    expect(container.querySelector('[data-testid="prettified-json-variable"]')).toBeNull();
  });

  it('does not parse ordinary strings or oversized JSON strings', () => {
    const plainText = 'plain-text-json-guard-sentinel';
    const oversizedJson = `{"payload":"${'x'.repeat(512)}"}`;
    mockTableState(createMockTable({ vars: [plainText, oversizedJson] }));
    settings.setState({
      inComparisonMode: false,
      renderMarkdown: false,
      prettifyJson: true,
    });
    const parseSpy = vi.spyOn(JSON, 'parse');

    const { container } = renderWithProviders(ui({ ...defaultProps, maxTextLength: 25 }));

    expect(parseSpy.mock.calls.some(([value]) => value === plainText)).toBe(false);
    expect(parseSpy.mock.calls.some(([value]) => value === oversizedJson)).toBe(false);
    expect(container.querySelector('[data-testid="prettified-json-variable"]')).toBeNull();
    parseSpy.mockRestore();
  });

  it.each(['', '\n'.repeat(80), ' '.repeat(1024)])(
    'keeps padded oversized JSON literal without parsing %#',
    (padding) => {
      const oversizedJson =
        padding +
        JSON.stringify({
          label: '**oversized-json**',
          payload: 'x'.repeat(520),
        });
      mockTableState(
        createMockTable({
          vars: [oversizedJson],
          transformedDisplayVars: { __transformed_payload: oversizedJson },
        }),
      );
      settings.setState({
        inComparisonMode: false,
        renderMarkdown: true,
        prettifyJson: true,
      });
      const parseSpy = vi.spyOn(JSON, 'parse');

      const { container } = renderWithProviders(ui({ ...defaultProps, maxTextLength: 2_000 }));

      expect(parseSpy.mock.calls.some(([value]) => value === oversizedJson)).toBe(false);
      expect(container.querySelectorAll('[data-testid="literal-json-variable"]')).toHaveLength(2);
      expect(
        Array.from(container.querySelectorAll('[data-testid="literal-json-variable"]')).map(
          (cell) => cell.textContent,
        ),
      ).toEqual([oversizedJson, oversizedJson]);
      expect(
        Array.from(container.querySelectorAll('strong')).some((element) =>
          element.textContent?.includes('oversized-json'),
        ),
      ).toBe(false);
      parseSpy.mockRestore();
    },
  );

  it('conservatively renders oversized whitespace without an unbounded boundary scan', () => {
    const oversizedWhitespace = '\n'.repeat(10_000);
    mockTableState(createMockTable({ vars: [oversizedWhitespace] }));
    settings.setState({
      inComparisonMode: false,
      renderMarkdown: true,
      prettifyJson: true,
    });
    const parseSpy = vi.spyOn(JSON, 'parse');
    const splitSpy = vi.spyOn(String.prototype, 'split');

    const { container } = renderWithProviders(ui({ ...defaultProps, maxTextLength: 25 }));

    expect(parseSpy.mock.calls.some(([value]) => value === oversizedWhitespace)).toBe(false);
    expect(
      splitSpy.mock.calls.some(
        ([separator]) => separator instanceof RegExp && separator.source === '\\r?\\n',
      ),
    ).toBe(false);
    expect(container.querySelector('[data-testid="literal-json-variable"]')).toBeInTheDocument();
    parseSpy.mockRestore();
    splitSpy.mockRestore();
  });

  it.each([
    ['long leading', `${'\n'.repeat(80)}**ordinary-markdown**${'x'.repeat(530)}}`],
    ['leading', `${'\n'.repeat(64)}**ordinary-markdown**`],
    ['trailing', `**ordinary-markdown**${' '.repeat(64)}`],
  ])('does not classify ordinary Markdown with %s whitespace as JSON', (_position, markdown) => {
    mockTableState(createMockTable({ vars: [markdown] }));
    settings.setState({
      inComparisonMode: false,
      renderMarkdown: true,
      prettifyJson: true,
    });

    const { container } = renderWithProviders(ui({ ...defaultProps, maxTextLength: 1_000 }));

    expect(container.querySelector('[data-testid="literal-json-variable"]')).toBeNull();
    expect(
      Array.from(container.querySelectorAll('strong')).some(
        (element) => element.textContent === 'ordinary-markdown',
      ),
    ).toBe(true);
  });

  it.each([false, true])(
    'keeps over-budget valid JSON literal when markdown rendering is %s',
    (renderMarkdown) => {
      const expansiveJson = JSON.stringify({
        label: '**keep-stars**',
        values: Array.from({ length: 100 }, () => 0),
      });
      expect(expansiveJson.length).toBeLessThan(512);
      mockTableState(createMockTable({ vars: [expansiveJson] }));
      settings.setState({
        inComparisonMode: false,
        renderMarkdown,
        prettifyJson: true,
      });

      const { container } = renderWithProviders(ui({ ...defaultProps, maxTextLength: 1_000 }));

      expect(container.textContent).toContain(expansiveJson);
      expect(container.querySelector('[data-testid="prettified-json-variable"]')).toBeNull();
      expect(
        Array.from(container.querySelectorAll('strong')).some((element) =>
          element.textContent?.includes('keep-stars'),
        ),
      ).toBe(false);
      if (renderMarkdown) {
        expect(container.querySelector('[data-testid="literal-json-variable"]')?.textContent).toBe(
          expansiveJson,
        );
      }
    },
  );

  it('memoizes JSON parsing across unrelated table renders', () => {
    const json = '{"memoized":true}';
    mockTableState(
      createMockTable({
        vars: [json],
        transformedDisplayVars: { __transformed_payload: json },
      }),
    );
    settings.setState({
      inComparisonMode: false,
      renderMarkdown: false,
      prettifyJson: true,
    });
    const parseSpy = vi.spyOn(JSON, 'parse');
    const countJsonParses = () => parseSpy.mock.calls.filter(([value]) => value === json).length;

    const { rerender } = renderWithProviders(ui(defaultProps));
    const initialParseCount = countJsonParses();
    expect(initialParseCount).toBeGreaterThan(0);

    rerender(ui({ ...defaultProps, zoom: 1.01 }));
    expect(countJsonParses()).toBe(initialParseCount);
    parseSpy.mockRestore();
  });

  it('recomputes variable cells when display settings change', () => {
    const json = '{"toggle":true}';
    mockTableState(
      createMockTable({
        vars: [json],
        transformedDisplayVars: { __transformed_payload: json },
      }),
    );
    const initial = {
      inComparisonMode: false,
      renderMarkdown: false,
      prettifyJson: false,
    };
    settings.setState(initial);

    const { container, rerender } = renderWithProviders(ui(defaultProps));
    expect(container.querySelector('[data-testid="prettified-json-variable"]')).toBeNull();

    act(() => settings.setState({ prettifyJson: true }));
    rerender(ui({ ...defaultProps, zoom: 1.01 }));
    expect(container.querySelectorAll('[data-testid="prettified-json-variable"]')).toHaveLength(2);

    act(() => settings.setState({ renderMarkdown: true }));
    rerender(ui({ ...defaultProps, zoom: 1.02 }));
    expect(
      Array.from(container.querySelectorAll('code')).filter((code) => code.textContent),
    ).toHaveLength(2);

    act(() => settings.setState({ renderMarkdown: false, prettifyJson: false }));
    rerender(ui({ ...defaultProps, zoom: 1.03 }));
    expect(container.querySelector('[data-testid="prettified-json-variable"]')).toBeNull();
    expect(container).toHaveTextContent(json);
  });

  it('exposes truncation controls for expanded JSON to keyboard users', () => {
    const compactJson = JSON.stringify(
      Object.fromEntries(Array.from({ length: 21 }, (_, index) => [`k${index}`, index])),
    );
    expect(compactJson.length).toBeLessThan(250);
    mockTableState(createMockTable({ vars: [compactJson] }));
    settings.setState({
      inComparisonMode: false,
      renderMarkdown: false,
      prettifyJson: true,
    });

    renderWithProviders(ui({ ...defaultProps, maxTextLength: 250 }));

    expect(screen.getByRole('button', { name: 'Show full text' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });
});
