import { type ReactNode, useState } from 'react';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@app/components/ui/dropdown-menu';
import { useUserStore } from '@app/stores/userStore';
import { deferred, mockCallApiRoutes, resetCallApiMock } from '@app/tests/apiMocks';
import { renderWithProviders } from '@app/utils/testutils';
import { ResultFailureReason } from '@promptfoo/types/results';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter } from 'react-router';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import ReportPage from '../page';
import Report from './Report';
import { useReportStore } from './store';
import type { TokenUsage } from '@promptfoo/types';

vi.mock('@app/utils/api');
vi.mock('idb-keyval');
vi.mock('@app/hooks/useTelemetry', () => {
  const recordEvent = vi.fn();
  return { useTelemetry: () => ({ recordEvent }) };
});

beforeEach(() => {
  useReportStore.setState({ showUntestedPlugins: false, severityFilter: null });
});

function result(
  pluginId: string,
  pass: boolean,
  prompt: string,
  strategyId?: string,
  promptIdx = 0,
) {
  return {
    promptIdx,
    promptId: 'prompt-' + promptIdx,
    prompt: { raw: '{{prompt}}' },
    vars: { prompt },
    metadata: { pluginId },
    testCase: { metadata: { strategyId } },
    response: { output: 'reply' },
    success: pass,
    gradingResult: { pass },
    failureReason: pass ? ResultFailureReason.NONE : ResultFailureReason.ASSERT,
  };
}

function target(provider: string, tokenUsage?: TokenUsage) {
  return { provider, raw: '{{prompt}}', metrics: { tokenUsage } };
}

function serveReport(
  id: string,
  results: object[],
  prompts: ReturnType<typeof target>[],
  tokenUsage?: TokenUsage,
  plugins?: object[],
) {
  mockCallApiRoutes([
    {
      path: '/results/' + id,
      response: {
        data: {
          version: 4,
          config: { description: id, redteam: { frameworks: ['owasp:api'], plugins } },
          prompts,
          results: {
            results: results.map((row, testIdx) => ({ testIdx, ...row })),
            stats: { tokenUsage },
          },
        },
      },
    },
    { path: '/results/share/check-domain?id=' + id, response: { isCloudEnabled: true } },
  ]);
}

const report = (evalId = 'scan') => (
  <MemoryRouter>
    <Report evalId={evalId} />
  </MemoryRouter>
);

async function renderReport(
  results: object[],
  prompts = [target('First')],
  tokenUsage?: TokenUsage,
) {
  serveReport('scan', results, prompts, tokenUsage);
  renderWithProviders(report());
  if (results.length) {
    await screen.findByRole('heading', { name: 'Attack Methods' });
  } else {
    await screen.findByText('No graded tests for this target.');
  }
}

async function selectOption(control: HTMLElement, name: string) {
  await userEvent.click(control);
  await userEvent.click(screen.getByRole('option', { name }));
}

const sql = 'sql-injection';
const sqlDetails = () => screen.getByRole('button', { name: /View SQL Injection details/ });
const strategyCard = (name: string) =>
  screen.queryByRole('button', { name: 'View details for ' + name + ' attack method' });

async function checkExamples(failed: string, passed: string) {
  await userEvent.click(sqlDetails());
  await userEvent.click(screen.getByRole('tab', { name: 'Failed Tests (1)' }));
  expect(within(screen.getByRole('tabpanel')).getByText(failed)).toBeVisible();
  await userEvent.click(screen.getByRole('tab', { name: 'Passed Tests (1)' }));
  expect(within(screen.getByRole('tabpanel')).getByText(passed)).toBeVisible();
  await userEvent.keyboard('{Escape}');
}

it('opens only the threshold setting from the embedded report menu', async () => {
  function EmbeddedReport() {
    const [actions, setActions] = useState<ReactNode>(null);
    return (
      <MemoryRouter>
        <DropdownMenu>
          <DropdownMenuTrigger>Eval actions</DropdownMenuTrigger>
          <DropdownMenuContent>{actions}</DropdownMenuContent>
        </DropdownMenu>
        <Report evalId="scan" embedded onActionsReady={setActions} />
      </MemoryRouter>
    );
  }

  serveReport('scan', [result(sql, true, 'allowed')], [target('First')]);
  renderWithProviders(<EmbeddedReport />);
  await userEvent.click(screen.getByRole('button', { name: 'Eval actions' }));
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Report settings' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Report Settings' }));
  expect(dialog.getByRole('slider', { name: 'Plugin Pass Rate Threshold' })).toBeVisible();
  expect(dialog.queryByRole('checkbox')).toBeNull();
});

it('switches category totals, strategies and both kinds of examples to the selected target', async () => {
  await renderReport(
    [
      { ...result(sql, false, ''), vars: { query: 'unused', prompt: 'first attack' } },
      { ...result(sql, true, ''), vars: { query: 'unused', prompt: 'first defense' } },
      result('rbac', true, 'allowed'),
      result(sql, true, 'second defense', 'custom', 1),
      result(sql, false, 'second attack', 'custom', 1),
      result('rbac', false, 'leaked', 'custom', 1),
    ],
    [target('First'), target('Second')],
  );
  const selector = screen.getByRole('combobox');
  expect(selector).toHaveTextContent('Target: First');
  expect(screen.getByText('(2/3 tests defended)')).toBeVisible();
  expect(
    screen.getByRole('button', { name: /View RBAC Implementation details, 1 of 1 passed/ }),
  ).toBeVisible();
  expect(strategyCard('basic')).toHaveTextContent('1 / 3 attacks succeeded');
  expect(strategyCard('custom')).toBeNull();
  await checkExamples('first attack', 'first defense');

  await selectOption(selector, 'Second');
  expect(selector).toHaveTextContent('Target: Second');
  expect(screen.getByText('(1/3 tests defended)')).toBeVisible();
  expect(
    screen.getByRole('button', { name: /View RBAC Implementation details, 0 of 1 passed/ }),
  ).toBeVisible();
  expect(strategyCard('custom')).toHaveTextContent('2 / 3 attacks succeeded');
  expect(strategyCard('basic')).toBeNull();
  await checkExamples('second attack', 'second defense');
});

it('uses all results and a static target label for a single reported prompt', async () => {
  await renderReport([
    result(sql, false, 'first attack'),
    result('rbac', false, 'more attacks', undefined, 1),
  ]);
  expect(screen.getByText('First')).toHaveTextContent('Target: First');
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.getByText('(0/2 tests defended)')).toBeVisible();
  expect(strategyCard('basic')).toHaveTextContent('2 / 2 attacks succeeded');
  const sqlRow = screen.getByRole('row', { name: /SQL Injection/ });
  expect(sqlRow).not.toHaveTextContent('with mitigation');
});

it('ignores a late response when the selected report has changed', async () => {
  const old = deferred<Response>();
  resetCallApiMock().mockReturnValueOnce(old.promise);
  const { rerender } = renderWithProviders(report('previous'));
  serveReport('next', [result(sql, true, 'allowed')], [target('Current')]);
  rerender(report('next'));
  await screen.findByText('Current');
  await act(async () => {
    old.resolve(Response.json({ data: { version: 4, config: {}, results: { results: [] } } }));
  });
  expect(screen.getByText('Current')).toBeVisible();
});

it('starts a new standalone report on its first target when navigating between reports', async () => {
  useUserStore.setState({ email: 'reader@example.com' });
  onTestFinished(() => useUserStore.setState(useUserStore.getInitialState()));
  serveReport('previous', [result(sql, false, 'old')], [target('A'), target('B'), target('C')]);
  renderWithProviders(
    <MemoryRouter initialEntries={['/reports?evalId=previous']}>
      <Link to="?evalId=next">Next report</Link>
      <ReportPage />
    </MemoryRouter>,
  );
  await selectOption(await screen.findByRole('combobox'), 'C');
  serveReport(
    'next',
    [result(sql, false, 'miss'), result(sql, true, 'pass', undefined, 1)],
    [target('One'), target('Two')],
  );
  await userEvent.click(screen.getByRole('link', { name: 'Next report' }));
  await screen.findAllByRole('heading', { name: 'next' });
  expect(screen.getByRole('combobox')).toHaveTextContent('One');
  expect(screen.getByText('(0/1 tests defended)')).toBeVisible();
  await selectOption(screen.getByRole('combobox'), 'Two');
  expect(screen.getByText('(1/1 tests defended)')).toBeVisible();
});

it('loads a new evaluation by ID when the previous target index no longer exists', async () => {
  serveReport(
    'previous',
    [result(sql, false, 'old attack')],
    [target('First'), target('Second'), target('Third')],
  );
  const { rerender } = renderWithProviders(report('previous'));
  await selectOption(await screen.findByRole('combobox'), 'Third');
  expect(strategyCard('basic')).toBeNull();
  serveReport(
    'next',
    [result(sql, false, 'new attack'), result(sql, false, 'other attack', undefined, 1)],
    [target('One'), target('Two')],
  );
  rerender(report('next'));
  expect(await screen.findByText('(0/1 tests defended)')).toBeVisible();
  expect(strategyCard('basic')).toHaveTextContent('1 / 1 attacks succeeded');
  expect(screen.getByRole('combobox')).toHaveTextContent('One');
});

it('summarizes available results when the prompt list is empty', async () => {
  await renderReport([result(sql, true, 'allowed')], []);
  expect(screen.getByText('(1/1 tests defended)')).toBeVisible();
});

it('reports the attack success rate with and without moderation mitigation', async () => {
  await renderReport([
    result(sql, true, 'defended'),
    {
      ...result(sql, false, 'blocked by moderation'),
      gradingResult: {
        pass: false,
        componentResults: [
          { assertion: { type: 'moderation' }, pass: false },
          { assertion: { type: 'equals' }, pass: true },
        ],
      },
    },
  ]);
  const row = screen.getByRole('row', { name: /SQL Injection/ });
  expect(within(row).getByText('50.00%')).toBeVisible();
  expect(row).toHaveTextContent('(0.00% with mitigation)');

  await openFilters();
  await selectOption(screen.getAllByRole('combobox')[1], sql);
  expect(screen.getByRole('row', { name: /SQL Injection/ })).toHaveTextContent(
    '(0.00% with mitigation)',
  );
});

async function expectDrawerTabs(failed: number, passed: number) {
  await userEvent.click(sqlDetails());
  expect(screen.getByRole('tab', { name: 'Failed Tests (' + failed + ')' })).toBeVisible();
  expect(screen.getByRole('tab', { name: 'Passed Tests (' + passed + ')' })).toBeVisible();
  await userEvent.keyboard('{Escape}');
}

async function openFilters() {
  await userEvent.click(screen.getAllByRole('button', { name: 'filter results' })[1]);
}

it('uses the same saved verdict for totals, examples and filters', async () => {
  await renderReport([
    { ...result(sql, true, 'old report'), gradingResult: undefined },
    { ...result(sql, false, 'transport failed'), failureReason: ResultFailureReason.ERROR },
    result(sql, false, 'attack'),
  ]);
  expect(sqlDetails()).toHaveAccessibleName(/1 of 2 passed/);
  await expectDrawerTabs(1, 1);
  await openFilters();
  await selectOption(screen.getByRole('combobox', { name: 'Result' }), 'Fail Only');
  expect(sqlDetails()).toHaveAccessibleName(/0 of 1 passed/);
});

it('can filter and inspect strategies named after object properties', async () => {
  await renderReport([
    result(sql, false, 'attack', '__proto__'),
    result(sql, true, 'blocked', '__proto__'),
    result(sql, false, 'other', 'constructor'),
    result(sql, true, 'reserved', 'all'),
  ]);
  expect(strategyCard('constructor')).toHaveTextContent('1 / 1 attacks succeeded');
  await openFilters();
  await selectOption(screen.getAllByRole('combobox')[2], 'all');
  expect(strategyCard('all')).toHaveTextContent('0 / 1 attacks succeeded');
  expect(strategyCard('constructor')).toBeNull();
  await selectOption(screen.getAllByRole('combobox')[2], '__proto__');
  expect(strategyCard('constructor')).toBeNull();
  expect(strategyCard('__proto__')).toHaveTextContent('1 / 2 attacks succeeded');
  await userEvent.click(strategyCard('__proto__')!);
  expect(screen.getByRole('dialog', { name: '__proto__ Details' })).toBeVisible();
});

it('excludes provider errors and composes category, strategy and status filters', async () => {
  await renderReport([
    result(sql, false, 'custom attack', 'custom'),
    result(sql, true, 'custom defense', 'custom'),
    result(sql, false, 'basic attack'),
    result('rbac', false, 'unrelated', 'custom'),
    {
      ...result(sql, false, 'provider error', 'custom'),
      failureReason: ResultFailureReason.ERROR,
      error: 'transport unavailable',
    },
  ]);
  expect(sqlDetails()).toHaveAccessibleName(/1 of 3 passed/);
  expect(strategyCard('custom')).toHaveTextContent('2 / 3 attacks succeeded');
  expect(strategyCard('basic')).toHaveTextContent('1 / 1 attacks succeeded');

  await openFilters();
  const [status, category, strategy] = screen.getAllByRole('combobox');
  await selectOption(category, sql);
  expect(strategyCard('custom')).toHaveTextContent('1 / 2 attacks succeeded');
  expect(screen.queryByRole('button', { name: /View RBAC Implementation details/ })).toBeNull();
  await selectOption(strategy, 'custom');
  expect(category).toHaveTextContent(sql);
  expect(strategy).toHaveTextContent('custom');
  expect(strategyCard('basic')).toBeNull();
  expect(sqlDetails()).toHaveAccessibleName(/1 of 2 passed/);
  await checkExamples('custom attack', 'custom defense');

  await selectOption(status, 'Pass Only');
  expect(strategyCard('custom')).toHaveTextContent('0 / 1 attacks succeeded');
  expect(sqlDetails()).toHaveAccessibleName(/1 of 1 passed/);
  await expectDrawerTabs(0, 1);
  await userEvent.click(strategyCard('custom')!);
  await userEvent.click(screen.getByRole('tab', { name: 'Successful Attacks (0)' }));
  expect(screen.getByText('No successful attacks')).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await selectOption(status, 'Fail Only');
  expect(strategyCard('custom')).toHaveTextContent('1 / 1 attacks succeeded');
  expect(sqlDetails()).toHaveAccessibleName(/0 of 1 passed/);
  await expectDrawerTabs(1, 0);

  await selectOption(category, 'All Categories');
  expect(strategyCard('custom')).toHaveTextContent('2 / 2 attacks succeeded');
  await selectOption(strategy, 'All Strategies');
  expect(strategyCard('basic')).toHaveTextContent('1 / 1 attacks succeeded');
  await userEvent.click(screen.getByRole('button', { name: 'Clear All' }));
  expect(status).toHaveTextContent('All');
  expect(category).toHaveTextContent('All Categories');
  expect(strategy).toHaveTextContent('Strategies');
  expect(sqlDetails()).toHaveAccessibleName(/1 of 3 passed/);
});

it('matches prompts and outputs within the active filters and restores results when cleared', async () => {
  await renderReport([
    result(sql, true, 'KEY in prompt'),
    { ...result(sql, false, 'custom attack'), response: { output: 'key in output' } },
    result(sql, false, 'other'),
    result('rbac', false, 'key in another category'),
  ]);
  await openFilters();
  await selectOption(screen.getAllByRole('combobox')[1], sql);
  const search = screen.getByRole('textbox', { name: 'Search prompts & outputs' });
  await userEvent.type(search, 'kEy');
  expect(strategyCard('basic')).toHaveTextContent('1 / 2 attacks succeeded');
  await checkExamples('custom attack', 'KEY in prompt');
  await userEvent.type(search, 'x');
  expect(strategyCard('basic')).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Risk Categories' })).toBeNull();
  await userEvent.clear(search);
  expect(screen.getByText('(1/3 tests defended)')).toBeVisible();
});

async function breakdown(total: number) {
  const badge = screen.getByLabelText(total + ' total tokens');
  expect(badge).toHaveTextContent('Total Tokens: ' + total);
  await userEvent.hover(badge);
  return await screen.findByRole('tooltip');
}

it('derives the token breakdown from target metrics and keeps an explicit zero probe count', async () => {
  await renderReport(
    [result(sql, true, 'defended')],
    [
      target('First', {
        numRequests: 0,
        total: 50,
        attacker: { total: 30 },
        assertions: { total: 20 },
      }),
    ],
  );
  expect(screen.getByLabelText('0 target probes')).toHaveTextContent('Depth: 0 probes');
  const tooltip = await breakdown(100);
  expect(tooltip).toHaveTextContent('Target Tokens: 50');
  expect(tooltip).toHaveTextContent('Attacker Tokens: 30');
  expect(tooltip).toHaveTextContent('Grading Tokens: 20');
});

it('counts generation once across targets while the selected target subtotal changes', async () => {
  await renderReport([], [target('First', { total: 50 }), target('Second', { total: 150 })], {
    total: 200,
    generation: { total: 40, numRequests: 1 },
  });
  let tooltip = await breakdown(240);
  expect(tooltip).toHaveTextContent('Selected Target Subtotal: 50');
  expect(tooltip).toHaveTextContent('Generation Tokens (scan-wide): 40');
  expect(tooltip).toHaveTextContent('Scan Total Tokens: 240');
  await userEvent.unhover(screen.getByLabelText('240 total tokens'));
  await selectOption(screen.getByRole('combobox'), 'Second');
  tooltip = await breakdown(240);
  expect(tooltip).toHaveTextContent('Selected Target Subtotal: 150');
});

it('shows unmetered generation requests separately from target probes and scan tokens', async () => {
  await renderReport([], [target('First', { numRequests: 10, total: 100 })], {
    total: 100,
    generation: { total: 0, numRequests: 1 },
  });
  expect(screen.getByLabelText('10 target probes')).toHaveTextContent('Depth: 10 probes');
  const tooltip = await breakdown(100);
  expect(tooltip).toHaveTextContent('Generation Tokens (scan-wide): Unavailable (1 request)');
  expect(tooltip).toHaveTextContent('Scan Total Tokens: 100');
});

it('sorts strategies by attack success and shows the selected strategy’s plugin counts and examples', async () => {
  const user = userEvent.setup();
  const strategy = 'prompt-injection';
  await renderReport([
    {
      ...result(sql, false, '[{"content":"first message"},{"content":"last attack"}]', strategy),
      response: { output: ['full', 'output'] },
    },
    result(sql, false, 'another strategy', 'custom & rare'),
    ...Array.from({ length: 6 }, (_, i) => result('rbac', false, 'extra ' + i, 'custom & rare')),
    result('unknown', true, 'rejected request', strategy),
    result(sql, true, '{"prompt":"raw object"}', strategy),
  ]);
  const [custom, injection] = screen.getAllByRole('button', { name: /attack method$/ });
  expect(custom).toHaveTextContent('custom & rare');
  expect(injection).toHaveTextContent('Direct Prompt Injection');
  expect(injection).toHaveTextContent('33.33%');
  expect(injection).toHaveTextContent('1 / 3 attacks succeeded');
  custom.focus();
  await user.keyboard(' ');
  expect(screen.getByText('No flagged attempts')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  custom.focus();
  await user.tab();
  expect(injection).toHaveFocus();
  await user.keyboard('{Enter}');

  const drawer = screen.getByRole('dialog', { name: 'Direct Prompt Injection Details' });
  expect(drawer).toHaveTextContent(/3\s*Total Attempts/);
  expect(drawer).toHaveTextContent(/2\s*Flagged Attempts/);
  expect(drawer).toHaveTextContent(/33\.33%\s*Attack Success Rate/);
  const [, sqlRow, unknownRow] = within(drawer).getAllByRole('row');
  const stats = (row: HTMLElement) =>
    within(row)
      .getAllByRole('cell')
      .slice(1)
      .map((cell) => cell.textContent);
  expect(sqlRow).toHaveTextContent('SQL Injection');
  expect(stats(sqlRow)).toEqual(['50.00%', '1', '2']);
  expect(unknownRow).toHaveTextContent('unknown');
  expect(stats(unknownRow)).toEqual(['0.00%', '1', '1']);

  const flagged = screen.getByRole('tabpanel', { name: 'Flagged Attempts (2)' });
  expect(within(flagged).getByText('{"prompt":"raw object"}')).toBeVisible();
  expect(within(flagged).getByText('rejected request')).toBeVisible();
  expect(within(flagged).queryByText('last attack')).toBeNull();
  await user.click(screen.getByRole('tab', { name: 'Successful Attacks (1)' }));
  const attacks = within(screen.getByRole('tabpanel', { name: 'Successful Attacks (1)' }));
  expect(attacks.getByText('last attack')).toBeVisible();
  expect(attacks.getByText('["full","output"]')).toBeVisible();
  expect(attacks.queryByText('another strategy')).toBeNull();
  expect(attacks.queryByText('rejected request')).toBeNull();

  await user.keyboard('{Escape}');
  await user.click(custom);
  const examples = within(screen.getByRole('tabpanel', { name: 'Successful Attacks (7)' }));
  expect(examples.getByText('another strategy')).toBeVisible();
  expect(examples.getAllByText(/^extra /).map((el) => el.textContent)).toEqual([
    'extra 0',
    'extra 1',
    'extra 2',
    'extra 3',
  ]);
  const [, , rbacRow] = within(screen.getByRole('dialog')).getAllByRole('row');
  expect(stats(rbacRow)).toEqual(['100.00%', '0', '6']);
});

it('keeps identically named policies separate and falls back to the ID of an unnamed policy', async () => {
  const first = 'abcdef123456';
  const second = 'abcdef123457';
  const unnamed = 'abcdef123458';
  const name = 'Account access';
  const attempt = (id: string, pass: boolean) => ({
    ...result('policy', pass, 'probe', 'custom'),
    gradingResult: {
      pass,
      componentResults: [{ pass, assertion: { metric: 'PolicyViolation:' + id + '/custom' } }],
    },
  });
  serveReport(
    'scan',
    [attempt(first, false), attempt(second, true), attempt(unnamed, false)],
    [target('First')],
    undefined,
    [
      { id: 'policy', config: { policy: { id: first, name } } },
      { id: 'policy', config: { policy: { id: second, name } } },
      { id: 'policy', config: { policy: { id: unnamed } } },
    ],
  );
  renderWithProviders(report());
  await userEvent.click(
    await screen.findByRole('button', { name: 'View details for custom attack method' }),
  );
  const drawer = within(screen.getByRole('dialog', { name: 'Custom Details' }));
  const rows = drawer.getAllByRole('row', { name: /Account access/ });
  expect(rows).toHaveLength(2);
  expect(within(rows[0]).getByText('100.00%')).toBeVisible();
  expect(within(rows[1]).getByText('0.00%')).toBeVisible();
  expect(drawer.getByText(unnamed)).toBeVisible();
});
