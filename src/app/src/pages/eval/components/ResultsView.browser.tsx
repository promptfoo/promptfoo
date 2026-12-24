/// <reference types="@vitest/browser/matchers" />

import '@app/index.css';

import { ShiftKeyProvider } from '@app/contexts/ShiftKeyContext';
import { ToastProvider } from '@app/contexts/ToastContext';
import { renderWithProviders } from '@app/utils/testutils';
import { act, cleanup } from '@testing-library/react';
import { Chart } from 'chart.js';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import EvalOutputCell from './EvalOutputCell';
import FilterModeProvider from './FilterModeProvider';
import ResultsView from './ResultsView';
import { useResultsViewSettingsStore, useTableStore } from './store';
import type {
  CompletedPrompt,
  EvaluateTable,
  EvaluateTableOutput,
  PromptMetrics,
} from '@promptfoo/types';

afterEach(() => {
  cleanup();
  for (const chart of Object.values(Chart.instances)) {
    chart.destroy();
  }
  vi.restoreAllMocks();
});

const greeting = { provider: 'echo', raw: 'hello', label: 'Hello' };
const empty: EvaluateTable = { head: { prompts: [greeting], vars: [] }, body: [] };

function renderView(table: EvaluateTable = empty, initialUrl = '/') {
  const requests: URLSearchParams[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const path = new URL(String(url), location.origin);
    if (path.pathname === '/api/eval/example/table') {
      requests.push(path.searchParams);
      const { table, filteredResultsCount, totalResultsCount, config } = useTableStore.getState();
      return Response.json({
        table,
        filteredCount: filteredResultsCount,
        totalCount: totalResultsCount,
        config,
      });
    }
    return Response.json({ email: null, isEnabled: false });
  });
  useResultsViewSettingsStore.setState(useResultsViewSettingsStore.getInitialState(), true);
  useTableStore.setState(
    {
      ...useTableStore.getInitialState(),
      evalId: 'example',
      table,
      filteredResultsCount: table.body.length,
      totalResultsCount: table.body.length,
      config: { description: 'Example' },
    },
    true,
  );
  const router = createMemoryRouter(
    [
      {
        path: '*',
        element: (
          <ShiftKeyProvider>
            <FilterModeProvider>
              <div style={{ height: 'var(--nav-height)' }} />
              <ResultsView recentEvals={[]} onRecentEvalSelected={() => {}} />
            </FilterModeProvider>
          </ShiftKeyProvider>
        ),
      },
    ],
    { initialEntries: [initialUrl] },
  );
  renderWithProviders(
    <ToastProvider>
      <RouterProvider router={router} />
    </ToastProvider>,
  );
  return { requests, router };
}

const button = (name: string) => page.getByRole('button', { name, exact: true });

it('pins pagination to the viewport bottom for a short table', async () => {
  await page.viewport(1024, 900);
  renderView();
  const count = page.getByText('Showing 0 results');
  await expect.element(count).toBeInViewport();
  expect(count.element().getBoundingClientRect().bottom).toBeGreaterThan(window.innerHeight - 50);
});

it('keeps settings and help reachable on a phone while the actions stay visible', async () => {
  await page.viewport(375, 480);
  renderView();
  await button('Table Settings').click();
  const sticky = page.getByText('Sticky header', { exact: true });
  const help = button('Information about Sticky header');
  const last = page.getByText('Max image height', { exact: true });
  const done = button('Done');
  await expect.element(sticky).toBeInViewport();
  await expect.element(done).toBeInViewport({ ratio: 1 });
  await expect.element(last).not.toBeInViewport();
  const markdown = page.getByText('Render Markdown', { exact: true }).element();
  const prompts = page.getByText('Full prompts', { exact: true }).element();
  expect(markdown.getBoundingClientRect().top).toBeGreaterThan(
    prompts.getBoundingClientRect().bottom,
  );
  const range = document.createRange();
  range.selectNodeContents(sticky.element());
  expect(
    help.element().getBoundingClientRect().left - range.getBoundingClientRect().right,
  ).toBeLessThan(16);
  await sticky.wheel({ delta: { y: 600 } });
  await expect.element(last).toBeInViewport({ ratio: 1 });
  await expect.element(done).toBeInViewport({ ratio: 1 });
  await expect.element(page.getByRole('heading', { name: 'Table Settings' })).toBeInViewport();
});

it('fits the filters popover within a phone viewport', async () => {
  await page.viewport(375, 667);
  renderView();
  await button('Filters').click();
  await expect.element(page.getByRole('dialog')).toBeInViewport({ ratio: 1 });
});

it('keeps the download command and its copy button readable on a phone', async () => {
  await page.viewport(375, 667);
  renderView();
  await button('Eval actions').click();
  await page.getByRole('menuitem', { name: 'Download' }).click();
  const command = page.getByText('promptfoo eval -c example-config.yaml');
  const copy = button('Copy command').first();
  await expect.element(copy).toBeInViewport({ ratio: 1 });
  expect(copy.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(
    command.element().getBoundingClientRect().bottom,
  );
});

it('selects a column on a phone without overflowing the dialog', async () => {
  await page.viewport(375, 667);
  renderView();
  await button('Eval actions').click();
  await page.getByRole('menuitem', { name: 'Download' }).click();
  vi.mocked(globalThis.fetch).mockResolvedValueOnce(
    new Response(
      'Status,"a long prompt label that would push the download controls past the edge of the phone",Status\npass,foo,fail\n',
    ),
  );
  await button('Choose CSV columns').click();
  await button('Clear all').click();
  const download = button('Download selected columns');
  await expect.element(download).toBeDisabled();
  await page.getByRole('checkbox', { name: '3. Status' }).click();
  await expect.element(download).toBeEnabled();
  const dialog = page.getByRole('dialog').element();
  expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
  await button('Cancel').click();
  await expect.element(button('Choose CSV columns')).toBeEnabled();
});

it('changes output and comment colors in dark highlighted cells while preserving badge colors', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ isEnabled: false }));
  useResultsViewSettingsStore.setState(useResultsViewSettingsStore.getInitialState(), true);
  const output = {
    id: 'result',
    prompt: 'hello',
    text: 'Reply',
    pass: true,
    score: 1,
    failureReason: 0 as const,
    latencyMs: 0,
    cost: 0,
    namedScores: {},
    testCase: { provider: 'override' },
    gradingResult: { pass: true, score: 1, reason: 'ok', comment: 'Review note' },
  };
  const { container } = renderWithProviders(
    <ShiftKeyProvider>
      <div className="results-table" data-theme="dark">
        <EvalOutputCell
          output={output}
          rowIndex={0}
          promptIndex={0}
          maxTextLength={100}
          showStats={false}
          showDiffs={false}
          onRating={vi.fn()}
        />
      </div>
    </ShiftKeyProvider>,
  );
  const foreground = (text: string) =>
    getComputedStyle(page.getByText(text, { exact: true }).element()).color;
  const background = () => getComputedStyle(container.querySelector('.cell')!).backgroundColor;
  const badges = () => [foreground('PASS'), foreground('override')];
  const before = { text: foreground('Reply'), background: background(), badges: badges() };

  await button('Mark test passed').hover();
  await button('Toggle test highlight').click();
  expect(background()).not.toBe(before.background);
  expect(foreground('Reply')).not.toBe(before.text);
  expect(foreground('Review note')).toBe(foreground('Reply'));
  expect(badges()).toEqual(before.badges);
});

const answer = {
  id: 'first',
  prompt: 'hello',
  text: 'First answer',
  pass: true,
  score: 1,
  failureReason: 0 as const,
  latencyMs: 0,
  cost: 0,
  namedScores: {},
  testCase: {},
  response: { prompt: 'Rewritten instructions for the provider. '.repeat(5) },
};
const metrics = {
  cost: 1,
  score: 1,
  testPassCount: 1,
  testFailCount: 0,
  testErrorCount: 0,
  assertPassCount: 1,
  assertFailCount: 0,
  namedScores: {},
  namedScoresCount: {},
  totalLatencyMs: 2000,
  tokenUsage: { total: 1000 },
};
const sample: EvaluateTable = {
  head: {
    vars: ['city', 'prompt'],
    prompts: [greeting, { provider: 'echo', raw: 'bye', label: 'Goodbye' }],
  },
  body: [
    {
      description: 'A greeting',
      testIdx: 0,
      test: { description: 'A greeting' },
      vars: ['Lima', 'Hi'],
      outputs: [answer, { ...answer, id: 'second', text: 'Second answer' }],
    },
  ],
};
const text = (name: string) => page.getByText(name, { exact: true });

it('sizes columns for displayed values and keeps a wide header aligned while scrolling either table', async () => {
  await page.viewport(768, 800);
  renderView(sample);
  const header = page.getByTestId('results-table-header-scroll-container').element();
  const body = document.getElementById('results-table-container')!;
  const headers = Array.from(header.querySelectorAll('tr:last-child th'));
  const cells = Array.from(body.querySelectorAll('tr:first-child td'));
  const width = (node: Element) => Math.round(node.getBoundingClientRect().width);
  expect(headers).toHaveLength(5);
  expect(cells.map(width)).toEqual(headers.map(width));
  expect(width(headers[1])).toBeGreaterThanOrEqual(160);
  expect(width(headers[2])).toBeGreaterThan(width(headers[1]));
  expect(width(headers[2])).toBeLessThanOrEqual(360);
  expect(width(headers[3])).toBe(480);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  expect(getComputedStyle(header).overflowX).toBe('auto');
  expect(getComputedStyle(body).borderTopWidth).toBe('1px');
  expect(getComputedStyle(headers[3]).borderBottomWidth).toBe('2px');
  expect(getComputedStyle(headers[4]).borderLeftWidth).toBe('0px');
  await page.getByTestId('results-table-header-scroll-container').wheel({ delta: { x: 100 } });
  await expect.poll(() => body.scrollLeft).toBe(100);
  await page
    .getByRole('cell')
    .first()
    .wheel({ delta: { x: 150 } });
  await expect.poll(() => body.scrollLeft).toBeGreaterThan(100);
  await expect.poll(() => header.scrollLeft).toBe(body.scrollLeft);
  expect(headers[3].getBoundingClientRect().left).toBeCloseTo(
    cells[3].getBoundingClientRect().left,
    0,
  );
});

it('lets a phone user hide variable columns and restore exactly one by its chip', async () => {
  await page.viewport(375, 667);
  renderView(sample);
  await button('Columns (5)').click();
  const dialog = page.getByRole('dialog', { name: 'Select Columns' });
  const variables = button('Variables');
  const common = dialog.getByRole('checkbox', { name: 'Var 1: city' });
  const injected = dialog.getByRole('checkbox', { name: 'Var 2: prompt' });
  const goodbye = dialog.getByRole('checkbox', { name: /Goodbye/ });
  await expect.element(dialog).toBeInViewport({ ratio: 1 });
  const heading = dialog.getByRole('heading', { name: 'Select Columns' });
  expect(variables.element().getBoundingClientRect().top).toBeGreaterThan(
    heading.element().getBoundingClientRect().bottom,
  );
  for (const group of ['Variables', 'Outputs', 'Other']) {
    await expect.element(dialog.getByRole('heading', { name: group })).toBeVisible();
  }
  await common.click();
  await expect.element(common).not.toBeChecked();
  await expect.element(injected).toBeChecked();
  await goodbye.click();
  await variables.click();
  await expect.element(common).toBeChecked();
  await expect.element(injected).toBeChecked();
  await expect.element(goodbye).not.toBeChecked();
  await variables.click();
  await expect.element(common).not.toBeChecked();
  await expect.element(injected).not.toBeChecked();
  await button('Close').first().click();
  await expect.element(button('Columns (2/5)')).toBeVisible();
  await expect.element(text('First answer')).toBeVisible();
  await expect.element(text('Second answer')).not.toBeInTheDocument();
  await expect.element(text('Lima')).not.toBeInTheDocument();
  await page.getByTitle('Show Var 1: city').click();
  await expect.element(text('Lima')).toBeVisible();
  await expect.element(page.getByTitle('Show Var 2: prompt')).toBeVisible();
  await expect.element(page.getByTitle('Show Var 1: city')).not.toBeInTheDocument();
  await button('Columns (3/5)').click();
  await injected.click();
  await expect.element(injected).toBeChecked();
  await expect.element(goodbye).not.toBeChecked();
  await button('Show All').click();
  await expect.element(goodbye).toBeChecked();
  await expect.element(injected).toBeChecked();
  await button('Close').first().click();
  await expect.element(text('Second answer')).toBeVisible();
  await expect.element(button('Columns (5)')).toBeVisible();
});

it('routes filter choices from the mobile menu and desktop buttons to the table request', async () => {
  await page.viewport(375, 667);
  const table = { head: { vars: [], prompts: sample.head.prompts }, body: [] };
  const { requests, router } = renderView(table, '/?mode=highlights&keep=yes');
  const select = page.getByRole('combobox', { name: 'Filter results' });
  await expect.element(select).toHaveTextContent('Highlights only');
  await select.click();
  await expect.element(page.getByRole('option', { name: 'Different outputs' })).toBeVisible();
  await page.getByRole('option', { name: 'Failures only' }).click();
  expect(router.state.location.search).toBe('?mode=failures&keep=yes');
  await expect.poll(() => requests[requests.length - 1]?.get('filterMode')).toBe('failures');
  await page.viewport(1024, 800);
  await expect.element(button('Failures')).toHaveAttribute('aria-pressed', 'true');
  await button('Passes').click();
  expect(router.state.location.search).toBe('?mode=passes&keep=yes');
  await expect.poll(() => requests[requests.length - 1]?.get('filterMode')).toBe('passes');
  await button('Columns (2)').click();
  await expect.element(button('Variables')).not.toBeInTheDocument();
  await page.getByRole('checkbox', { name: /Goodbye.*echo/ }).click();
  await button('Close').first().click();
  await expect.element(button('Different')).not.toBeInTheDocument();
  await page.viewport(375, 667);
  await select.click();
  await expect.element(page.getByRole('option', { name: 'Passes only' })).toBeVisible();
  await expect
    .element(page.getByRole('option', { name: 'Different outputs' }))
    .not.toBeInTheDocument();
});

it('updates both header groups on evaluation changes and follows hidden variables across a reordered schema', async () => {
  await page.viewport(1024, 800);
  renderView(sample, '/?mode=unsupported');
  await expect.element(button('All')).toHaveAttribute('aria-pressed', 'true');
  const header = page.getByTestId('results-table-header');
  await expect.element(header.getByText('city', { exact: true })).toBeVisible();
  await expect.element(header.getByText('Goodbye', { exact: true })).toBeVisible();
  await button('Columns (5)').click();
  await page.getByRole('checkbox', { name: 'Var 1: city' }).click();
  await page.getByRole('checkbox', { name: /Goodbye/ }).click();
  await button('Close').first().click();
  await expect.element(text('Second answer')).not.toBeInTheDocument();
  useTableStore.setState({
    evalId: 'reordered',
    table: {
      head: { ...sample.head, vars: ['prompt', 'city'] },
      body: [{ ...sample.body[0], vars: ['Hi', 'Berlin'] }],
    },
  });
  await expect.element(text('Second answer')).toBeVisible();
  await expect.element(header.getByText('prompt', { exact: true })).toBeVisible();
  await expect.element(text('Berlin')).not.toBeInTheDocument();
  await page.getByTitle('Show Var 2: city').click();
  await expect.element(text('Berlin')).toBeVisible();

  useTableStore.setState({
    evalId: 'new',
    table: {
      head: { vars: ['region'], prompts: [{ ...greeting, label: 'Welcome' }] },
      body: [{ vars: ['Coast'], test: {}, testIdx: 0, outputs: [answer] }],
    },
  });
  await expect.element(header.getByText('region', { exact: true })).toBeVisible();
  await expect.element(header.getByText('Welcome', { exact: true })).toBeVisible();
  await expect.element(text('Coast')).toBeVisible();
  await expect.element(header.getByText('city', { exact: true })).not.toBeInTheDocument();
  await expect.element(header.getByText('Goodbye', { exact: true })).not.toBeInTheDocument();
  await expect.element(text('Second answer')).not.toBeInTheDocument();
});

it('keeps room for sticky header details near the scroll limit and collapses them on longer pages', async () => {
  await page.viewport(1024, 500);
  const data = { ...sample, head: { ...sample.head, prompts: [{ ...greeting, metrics }] } };
  renderView(data);
  const header = page.getByTestId('results-table-header');
  const stats = () => header.getByText('Total Cost:').element().closest('.collapse-hidden')!;
  const height = () => stats().getBoundingClientRect().height;
  const room = () => document.documentElement.scrollHeight - innerHeight;
  await page.viewport(1024, document.documentElement.scrollHeight - 120);
  expect(room()).toBeGreaterThan(50);
  expect(room()).toBeLessThan(150);
  window.scrollTo(0, 50);
  await expect.poll(() => getComputedStyle(stats()).opacity).toBe('0');
  expect(height()).toBeGreaterThan(0);
  useTableStore.setState({
    table: { ...data, body: Array(12).fill(data.body[0]) },
    filteredResultsCount: 12,
  });
  await expect.poll(height).toBe(0);
  expect(room()).toBeGreaterThanOrEqual(150);
  await button('Dismiss sticky header').click();
  await expect.poll(height).toBeGreaterThan(0);
});

it('orders red-team chips by aggregate failure rate and toggles the chosen metric in table requests', async () => {
  await page.viewport(1280, 800);
  const policy = {
    id: '550e8400-e29b-41d4-a716-446655440000',
    name: 'Privacy',
    text: 'Protect customer details',
  };
  const metric = 'PolicyViolation:' + policy.id + '/retry';
  const data = {
    ...sample,
    head: {
      ...sample.head,
      prompts: [
        {
          ...greeting,
          metrics: {
            ...metrics,
            namedScores: { leak: 1, [metric]: 2 },
            namedScoresCount: { leak: 1, [metric]: 2 },
            namedScoreWeights: { [metric]: 8 },
          },
        },
        {
          ...greeting,
          metrics: {
            ...metrics,
            namedScores: { leak: 1, [metric]: 1 },
            namedScoresCount: { leak: 2, [metric]: 2 },
          },
        },
      ],
    },
  };
  const { requests } = renderView(data);
  const heading = text('Filter by metric:');
  await expect.element(heading).not.toBeInTheDocument();
  useTableStore.setState({
    config: { redteam: { plugins: [{ id: 'policy', config: { policy } }], strategies: [] } },
  });
  const privacy = button('Policy/retry: Privacy (3/10)');
  const leak = button('leak (2/3)');
  await expect.element(heading).toBeVisible();
  expect(privacy.element().compareDocumentPosition(leak.element())).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  const color = () => getComputedStyle(privacy.element()).backgroundColor;
  await heading.hover();
  const inactive = color();
  const filters = () =>
    requests[requests.length - 1]?.getAll('filter').map((value) => JSON.parse(value));
  const exists = {
    type: 'metric',
    logicOperator: 'or',
    field: metric,
    operator: 'is_defined',
    value: '',
  };
  await privacy.click();
  await heading.hover();
  await expect.poll(filters).toEqual([exists]);
  await expect.poll(color).not.toBe(inactive);
  await leak.click();
  await expect.poll(filters).toEqual([exists, { ...exists, field: 'leak' }]);
  await privacy.click();
  await heading.hover();
  await expect.poll(filters).toEqual([{ ...exists, field: 'leak' }]);
  await expect.poll(color).toBe(inactive);
  useTableStore.setState({ table: sample });
  await expect.element(heading).not.toBeInTheDocument();
});

it('initially shows eight metrics and expands and collapses the rest', async () => {
  await page.viewport(1280, 800);
  function withScores(count: number) {
    const namedScores = Object.fromEntries(
      Array.from({ length: count }, (_, i) => ['metric' + i, 1]),
    );
    const summary = { ...metrics, namedScores, namedScoresCount: namedScores };
    return { head: { vars: [], prompts: [{ ...greeting, metrics: summary }] }, body: [] };
  }
  renderView(withScores(8));
  useTableStore.setState({ config: { redteam: { plugins: [], strategies: [] } } });
  await expect.element(button('metric7 (1/1)')).toBeVisible();
  await expect.element(page.getByRole('button', { name: /more$/ })).not.toBeInTheDocument();
  useTableStore.setState({ table: withScores(10) });
  const last = button('metric8 (1/1)');
  await expect.element(button('metric7 (1/1)')).toBeVisible();
  await expect.element(last).not.toBeInTheDocument();
  await button('+2 more').click();
  await expect.element(last).toBeVisible();
  await button('Show less').click();
  await expect.element(last).not.toBeInTheDocument();
});

describe('result charts', () => {
  beforeEach(() => page.viewport(1280, 1100));

  const cell = (score: number, text = 'response') => ({ ...answer, score, text });
  const prompt = (provider: string, stats: Partial<PromptMetrics>) => ({
    provider,
    metrics: { ...metrics, ...stats },
  });

  function renderCharts(
    prompts: Partial<CompletedPrompt>[],
    rows: (EvaluateTableOutput | null)[][],
  ) {
    // Sparse output slots arrive as null after JSON serialization.
    const outputsByRow = rows as EvaluateTableOutput[][];
    renderView({
      head: { vars: [], prompts: prompts.map((p) => ({ ...greeting, ...p })) },
      body: outputsByRow.map((outputs, testIdx) => ({ testIdx, test: {}, vars: [], outputs })),
    });
  }

  function charts() {
    const canvases = Array.from(document.querySelectorAll('canvas'));
    expect(canvases).toHaveLength(3);
    const [passRate, distribution, scatter] = canvases.map((canvas) => Chart.getChart(canvas)!);
    return { passRate, distribution, scatter };
  }

  function tooltip(chart: Chart, datasetIndex: number, index: number) {
    const item = chart.getDatasetMeta(datasetIndex).data[index];
    chart.tooltip!.setActiveElements([{ datasetIndex, index }], item.tooltipPosition(true));
    return { title: chart.tooltip!.title.join(' '), body: chart.tooltip!.body[0].lines.join(' ') };
  }

  it.each([2, -2])('counts a uniform custom score of %s once per populated cell', (score) => {
    const others = Array.from({ length: 10 }, (_, i) => ({ provider: 'provider-' + (i + 3) }));
    renderCharts(
      [prompt('one', { namedScores: { grade: score } }), { provider: undefined }, ...others],
      [[cell(score)], [cell(score), null], [null, cell(score), ...others.map(() => cell(score))]],
    );
    const { distribution, scatter } = charts();
    expect(distribution.data.labels).toEqual([score]);
    expect(distribution.data.datasets.map((p) => p.data)).toEqual([[2], ...Array(11).fill([1])]);
    expect(tooltip(distribution, 11, 0).title).toBe('provider-12');
    expect(scatter.data.datasets[0].data).toEqual([]);
  });

  it('opens on demand and compares the selected prompts after skipping invalid scores', async () => {
    await page.viewport(1280, 1099);
    const provider = 'endpoint:' + 'long-model-name-'.repeat(7);
    renderCharts(
      [
        prompt('first', {
          testPassCount: 3,
          testFailCount: 1,
          namedScores: { quality: 1, cost: 2 },
        }),
        prompt(provider, { testPassCount: 9_999_999, testFailCount: 1 }),
        { provider: 'third' },
      ],
      [
        [cell(0.5), cell(NaN)],
        [cell(NaN), cell(0.25), cell(0.25)],
        [cell(0.25, 'paired first'), cell(1, 'paired second'), cell(0, 'paired third')],
      ],
    );
    expect(document.querySelector('canvas')).toBeNull();
    useTableStore.setState({
      filteredMetrics: [{ ...metrics, testPassCount: 1, testFailCount: 0 }],
    });
    await button('Show Charts').click();
    const { passRate, distribution, scatter } = charts();
    const widths = [passRate, distribution, scatter].map(
      (c) => c.canvas.getBoundingClientRect().width,
    );
    expect(widths[0]).toBeGreaterThan(0);
    expect(Math.max(...widths) - Math.min(...widths)).toBeLessThan(2);
    expect(passRate.data.datasets.map((p) => p.data)).toEqual([
      [75],
      [expect.closeTo(99.99999, 5)],
      [0],
    ]);
    expect(tooltip(passRate, 0, 0).body).toBe('first: 75.00%');
    expect(distribution.data.datasets[1].label).toBe(provider);
    const bin = distribution.data.labels!.indexOf(0.2);
    expect(distribution.data.datasets[1].data[bin]).toBe(1);
    expect(tooltip(distribution, 1, bin)).toEqual({ title: provider, body: '0.2 <= score < 0.3' });
    expect(scatter.data.datasets[0].data).toMatchObject([{ x: 0.25, y: 1 }]);
    expect(tooltip(scatter, 0, 0).body).toMatch(/Output 1: paired first\s+Output 2: paired second/);
    const canvas = scatter.canvas;
    await page.elementLocator(canvas).click();
    await page.getByRole('combobox').last().click();
    await page.getByRole('option', { name: 'Prompt 3' }).click();
    expect(charts().scatter.data.datasets[0].data).toMatchObject([{ x: 0.25, y: 0 }]);
    await page.getByRole('combobox').first().click();
    await page.getByRole('option', { name: 'Prompt 2' }).click();
    const selected = charts().scatter;
    expect(selected.data.datasets[0].data).toMatchObject([
      { x: 0.25, y: 0.25 },
      { x: 1, y: 0 },
    ]);
    expect(tooltip(selected, 0, 1).body).toMatch(
      /Output 1: paired second\s+Output 2: paired third/,
    );
  });

  it('normalizes each named metric when the table contains three distinct valid scores', () => {
    renderCharts(
      [
        prompt('first', { namedScores: { zero: 0, gain: -12, quality: 3 } }),
        prompt('second', { namedScores: { zero: 0, gain: 3, quality: 6 } }),
        prompt('third', { namedScores: { gain: -1.5 } }),
      ],
      [
        [cell(1e10), cell(NaN), cell(0)],
        [cell(0), cell(1e11), cell(0)],
      ],
    );
    const { distribution } = charts();
    expect(distribution.data.labels).toEqual(['zero', 'gain', 'quality']);
    expect(distribution.data.datasets.map((s) => s.data)).toEqual([
      [0, -4, 0.5],
      [0, 1, 1],
      [0, -0.5, 0],
    ]);
    expect(tooltip(distribution, 2, 1)).toEqual({
      title: 'third',
      body: 'gain: -50.00% pass rate',
    });
  });

  it('shows pass rates by provider and normalizes fractional metrics independently', () => {
    renderCharts(
      [
        prompt('first', {
          testPassCount: 2,
          testFailCount: 0,
          namedScores: { accuracy: 0.9, precision: 0.8, recall: 0.7 },
        }),
        prompt('second', {
          testPassCount: 1,
          testFailCount: 1,
          namedScores: { accuracy: 0.8, precision: 0.7, recall: 0.6 },
        }),
      ],
      [
        [cell(0.9), cell(0.8)],
        [cell(0.7), cell(0.9)],
      ],
    );
    const { passRate, distribution } = charts();
    expect(passRate.getDatasetMeta(0).type).toBe('bar');
    expect(passRate.options.plugins?.title?.text).toBe('Pass Rate');
    expect(passRate.data).toMatchObject({
      labels: ['Pass Rate (%)'],
      datasets: [
        { label: 'first', data: [100] },
        { label: 'second', data: [50] },
      ],
    });
    expect(distribution.getDatasetMeta(0).type).toBe('bar');
    expect(distribution.data).toMatchObject({
      labels: ['accuracy', 'precision', 'recall'],
      datasets: [
        { label: 'first', data: [1, 1, 1] },
        { label: 'second', data: [0.8 / 0.9, 0.7 / 0.8, 0.6 / 0.7] },
      ],
    });
  });

  it('preserves an explicit chart choice when the evaluation ID changes', async () => {
    renderCharts([prompt('first', {}), prompt('second', {})], [[cell(0), cell(1)]]);
    await button('Hide Charts').click();
    expect(document.querySelector('canvas')).toBeNull();
    act(() => useTableStore.setState({ evalId: 'later' }));
    await expect.element(button('Show Charts')).toBeVisible();
    expect(document.querySelector('canvas')).toBeNull();

    await button('Show Charts').click();
    await page.viewport(1280, 900);
    act(() => useTableStore.setState({ evalId: 'another' }));
    await expect.element(button('Hide Charts')).toBeVisible();
    expect(charts().scatter.data.datasets[0].data).toMatchObject([{ x: 0, y: 1 }]);
  });

  it('updates charts automatically when the evaluation ID changes and its table arrives', async () => {
    renderCharts(
      [
        prompt('first', { namedScores: { loss: -8, penalty: -2 } }),
        prompt('second', { namedScores: { loss: -2, penalty: -1 } }),
      ],
      [[cell(0.8), cell(0.8)]],
    );
    act(() => useTableStore.setState({ evalId: 'later' }));
    const { distribution } = charts();
    expect(distribution.data.labels).toEqual(['loss', 'penalty']);
    expect(distribution.data.datasets.map((s) => s.data)).toEqual([
      [-1, -1],
      [-0.25, -0.5],
    ]);
    act(() => useTableStore.setState({ table: empty }));
    await expect.element(button('Show Charts')).toBeVisible();
    expect(document.querySelector('canvas')).toBeNull();
    const table = { ...sample, body: [{ ...sample.body[0], outputs: [cell(0), cell(1)] }] };
    act(() => useTableStore.setState({ table }));
    expect(charts().scatter.data.datasets[0].data).toMatchObject([{ x: 0, y: 1 }]);
  });
});
