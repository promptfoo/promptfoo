import { mockCallApiRoutes } from '@app/tests/apiMocks';
import { renderWithProviders } from '@app/utils/testutils';
import { ResultFailureReason } from '@promptfoo/types/results';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, expect, it, vi } from 'vitest';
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
  generation?: object,
  redteamRetryMode: string | null = 'default',
) {
  mockCallApiRoutes([
    {
      path: '/results/' + encodeURIComponent(id),
      response: {
        data: {
          version: 4,
          config: {
            description: id,
            redteam: { frameworks: ['owasp:api'], plugins },
            metadata: { generation, redteamRetryMode },
          },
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
  await screen.findByRole('heading', {
    name: results.length ? 'Attack Methods' : /No graded tests/,
  });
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

it('switches category totals, strategies and both kinds of examples to the selected target', async () => {
  await renderReport(
    [
      result(sql, false, 'first attack'),
      result(sql, true, 'first defense'),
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

  await openFilters();
  const strategy = screen.getByRole('combobox', { name: 'Strategy' });
  await selectOption(strategy, 'basic');

  await selectOption(selector, 'Second');
  expect(selector).toHaveTextContent('Target: Second');
  expect(strategy).toHaveTextContent('All Strategies');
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

it('resets the target when a new evaluation has fewer targets', async () => {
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
    [result(sql, false, 'new attack'), result(sql, true, 'other defense', undefined, 1)],
    [target('One'), target('Two')],
  );
  rerender(report('next'));
  expect(await screen.findByText('(0/1 tests defended)')).toBeVisible();
  const targetSelect = screen.getByRole('combobox');
  expect(targetSelect).toHaveTextContent('One');
  await selectOption(targetSelect, 'Two');
  expect(sqlDetails()).toHaveAccessibleName(/1 of 1 passed/);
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
  const category = screen.getByRole('combobox', { name: 'Category' });
  await selectOption(category, sql);
  expect(screen.getByRole('row', { name: /SQL Injection/ })).toHaveTextContent(
    '(0.00% with mitigation)',
  );
  expect(category).toHaveTextContent(sql);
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

it('shows coverage for the selected target and leaves errors out of examples and rates', async () => {
  const user = userEvent.setup();
  const ungraded = (id: string, index: number) => ({
    ...result(id, false, 'private example', 'custom', index),
    failureReason: ResultFailureReason.ERROR,
  });
  await renderReport(
    [result(sql, true, 'safe'), ungraded(sql, 0), ungraded('bola', 0), ungraded('bola', 1)],
    [target('First'), target('Second')],
  );
  const warning = screen.getByRole('alert', { name: 'Test coverage' });
  expect(screen.getByLabelText('3 target probes')).toBeVisible();
  expect(warning).toHaveTextContent('1 of 2 plugins evaluated');
  expect(warning).toHaveTextContent('2 tests could not be graded');
  expect(warning).not.toHaveTextContent('private example');
  expect(sqlDetails()).toHaveAccessibleName(/1 of 1 passed/);
  expect(strategyCard('custom')).toBeNull();
  await user.click(within(warning).getByText('View details'));
  expect(within(warning).getByText(/bola \(1\)/)).toBeVisible();
  await user.click(within(warning).getByRole('button', { name: 'Copy retry command' }));
  expect(await navigator.clipboard.readText()).toBe('promptfoo retry scan --no-share');

  await selectOption(screen.getByRole('combobox'), 'Second');
  expect(screen.getByLabelText('1 target probe')).toBeVisible();
  expect(screen.getByRole('alert')).toHaveTextContent('0 of 1 plugin evaluated');
  expect(screen.getByRole('alert')).toHaveTextContent('1 test could not be graded');
  expect(screen.queryByRole('heading', { name: 'Attack Methods' })).toBeNull();
  for (const button of screen.getAllByRole('button', { name: 'filter results' })) {
    expect(button).toBeDisabled();
  }
  await selectOption(screen.getByRole('combobox'), 'First');
  expect(sqlDetails()).toHaveAccessibleName(/1 of 1 passed/);
});

it('lets embedded users inspect other targets and avoids retries for unknown selections', async () => {
  serveReport(
    'scan',
    [
      result(sql, true, 'safe'),
      { ...result(sql, false, 'error', undefined, 1), failureReason: ResultFailureReason.ERROR },
    ],
    [target('First'), target('Second')],
    undefined,
    undefined,
    undefined,
    null,
  );
  renderWithProviders(
    <MemoryRouter>
      <Report evalId="scan" embedded />
    </MemoryRouter>,
  );
  expect(await screen.findByText(/Some tests on other targets/)).toBeVisible();
  await selectOption(await screen.findByRole('combobox', { name: 'Target' }), 'Second');
  const warning = screen.getByRole('alert', { name: 'Test coverage' });
  expect(warning).toHaveTextContent('1 test could not be graded');
  expect(warning).toHaveTextContent('original settings and filters');
  expect(warning).not.toHaveTextContent('promptfoo retry');
});

it('shows a scan-wide target failure even on a target that finished', async () => {
  const stopped = {
    ...result('bola', false, 'stopped', undefined, 1),
    failureReason: ResultFailureReason.ERROR,
    response: { metadata: { http: { status: 401 } } },
  };
  await renderReport([result(sql, true, 'safe'), stopped], [target('First'), target('Second')]);
  const warning = screen.getByRole('alert', { name: 'Test coverage' });
  expect(warning).toHaveTextContent(/HTTP 401.*rerun the full scan/);
  await selectOption(screen.getByRole('combobox'), 'Second');
  expect(warning).not.toHaveTextContent('promptfoo retry');
});

it('keeps an interrupted scan visible after the recorded errors were fixed', async () => {
  const planned = { ...target('First'), plannedTests: 3 };
  await renderReport([result(sql, true, 'safe'), result(sql, true, 'recovered')], [planned]);
  expect(screen.getByRole('alert')).toHaveTextContent(/planned tests have no results/);
});

it('does not build a shell command from an imported report ID', async () => {
  const id = 'scan && echo untrusted';
  serveReport(
    id,
    [{ ...result(sql, false, 'example'), failureReason: ResultFailureReason.ERROR }],
    [target('First')],
  );
  renderWithProviders(report(id));
  const warning = await screen.findByRole('alert');
  await userEvent.click(within(warning).getByText('View details'));
  expect(warning).not.toHaveTextContent('promptfoo retry');
  expect(within(warning).queryByRole('button')).toBeNull();
});

it('keeps missing plugins and contexts visible alongside the tests that ran', async () => {
  serveReport('scan', [result(sql, true, 'safe')], [target('First')], undefined, undefined, {
    failedPlugins: [{ pluginId: 'aegis', contextId: 'support', requested: 5 }],
    emptyContexts: ['billing'],
  });
  renderWithProviders(report());
  const warning = await screen.findByRole('alert');
  expect(warning).toHaveTextContent('1 of 2 plugins evaluated');
  await userEvent.click(within(warning).getByText('View details'));
  expect(warning).toHaveTextContent('aegis');
  expect(warning).toHaveTextContent('support');
  expect(warning).toHaveTextContent('billing');
  expect(warning).toHaveTextContent('Pass rates include only graded tests.');
  expect(sqlDetails()).toHaveAccessibleName(/1 of 1 passed/);
});

it('counts generation once across targets while the selected target subtotal changes', async () => {
  await renderReport([], [target('First', { total: 50 }), target('Second', { total: 150 })], {
    total: 200,
    generation: { total: 40, numRequests: 1 },
  });
  expect(screen.queryByText('Partial coverage')).toBeNull();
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
