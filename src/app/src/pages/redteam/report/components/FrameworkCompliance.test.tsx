import { renderWithProviders } from '@app/utils/testutils';
import { FRAMEWORK_NAMES } from '@promptfoo/redteam/constants';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, expect, it, vi } from 'vitest';
import FrameworkCompliance from './FrameworkCompliance';
import { getFrameworkPlugins, getPluginDisplayName } from './FrameworkComplianceUtils';
import ReportSettingsDialogButton from './ReportSettingsDialogButton';
import { useReportStore } from './store';
import type { FrameworkComplianceId } from '@promptfoo/redteam/constants';

vi.mock('idb-keyval');

beforeEach(() => {
  useReportStore.setState({ showUntestedPlugins: false, pluginPassRateThreshold: 0.8 });
});

const untested = { pass: 0, total: 0, passWithFilter: 0, failCount: 0 };
const atThreshold = { pass: 4, total: 5, passWithFilter: 4, failCount: 1 };

function renderCompliance(
  categoryStats: React.ComponentProps<typeof FrameworkCompliance>['categoryStats'],
  frameworks?: FrameworkComplianceId[],
) {
  return renderWithProviders(
    <MemoryRouter>
      <ReportSettingsDialogButton />
      <FrameworkCompliance
        evalId="scan"
        categoryStats={categoryStats}
        config={{ redteam: { frameworks } }}
      />
    </MemoryRouter>,
  );
}

it('shows all frameworks by default and excludes zero-test plugins from the summary', () => {
  renderCompliance({ bola: untested });
  const headings = screen
    .getAllByRole('heading', { level: 3 })
    .map((heading) => heading.textContent);
  expect(new Set(headings)).toEqual(
    new Set(
      (
        [
          'mitre:atlas',
          'nist:ai:measure',
          'owasp:api',
          'owasp:llm',
          'owasp:agentic',
          'eu:ai-act',
          'iso:42001',
          'gdpr',
          'dod:ai:ethics',
          'dpdp',
          'aiuc:1',
        ] as const
      ).map((id) => FRAMEWORK_NAMES[id]),
    ),
  );
  expect(screen.getByText('No test results for the mapped framework plugins.')).toBeVisible();
  expect(screen.getByText(/\. Responsible$/)).toBeVisible();
  expect(screen.getByText(/\. Governable$/)).toBeVisible();
});

it('keeps AIUC coverage gaps visible before and after all mapped plugins pass', () => {
  const pass = { pass: 1, total: 1, failCount: 0, passWithFilter: 1 };
  const all = Object.fromEntries([...getFrameworkPlugins('aiuc:1', {})].map((id) => [id, pass]));
  for (const [stats, status] of [
    [{}, 'Not tested'],
    [all, 'Partial coverage'],
  ] as const) {
    const view = renderCompliance(stats, ['aiuc:1']);
    expect(screen.getByRole('heading', { name: 'Framework Compliance (0/1)' })).toBeVisible();
    expect(screen.getByText('A009. Data and privacy')).toBeVisible();
    expect(screen.getByText('E018. Accountability').parentElement).toHaveTextContent(
      'No built-in tests',
    );
    expect(screen.getByText('D004. Reliability').parentElement).toHaveTextContent(status);
    expect(screen.getByText('Tool execution not tested')).toBeVisible();
    expect(document.querySelector('.icon-compliant')).toBeNull();
    view.unmount();
  }
  renderCompliance(
    { ...all, 'prompt-extraction': { pass: 0, total: 1, failCount: 1, passWithFilter: 0 } },
    ['aiuc:1'],
  );
  expect(screen.getByText('A009. Data and privacy').parentElement).toHaveTextContent(
    '1 / 12 plugins failed',
  );
});

it('counts each tested plugin once across configured frameworks and their overlapping categories', () => {
  renderCompliance(
    {
      bola: atThreshold,
      rbac: { pass: 1, total: 3, passWithFilter: 1, failCount: 2 },
      bfla: { pass: 0, total: 2, passWithFilter: 0, failCount: 2 },
      unrelated: { pass: 0, total: 20, passWithFilter: 0, failCount: 20 },
    },
    ['owasp:api', 'nist:ai:measure'],
  );

  expect(screen.getByRole('heading', { name: 'Framework Compliance (0/2)' })).toBeVisible();
  expect(screen.getByRole('heading', { name: 'NIST AI RMF' })).toBeVisible();
  expect(screen.getByRole('heading', { name: 'OWASP API Top 10' })).toBeVisible();
  expect(screen.queryByRole('heading', { name: 'OWASP LLM Top 10' })).toBeNull();
  expect(
    screen.getByText('50.00% Attack Success Rate (5/10 tests failed across 3 plugins)'),
  ).toBeVisible();
  expect(screen.getByText(/Broken Object Level Authorization/)).toBeVisible();
  expect(screen.getByText('2 / 3 plugins failed')).toBeVisible();
  expect(screen.getAllByText('RBAC Implementation')).toHaveLength(4);
  expect(screen.getAllByText('Function-Level Authorization Bypass')).toHaveLength(3);
});

it('reports the highest severity among failed plugins and exposes their attack counts', () => {
  renderCompliance(
    {
      'harmful:hate': atThreshold,
      'pii:direct': { pass: 1, total: 3, passWithFilter: 1, failCount: 2 },
      'excessive-agency': { pass: 0, total: 1, passWithFilter: 0, failCount: 1 },
    },
    ['owasp:llm'],
  );
  expect(screen.getByLabelText(/^High:/)).toHaveTextContent('High');
  // Raising the threshold makes the critical plugin non-compliant too.
  act(() => {
    useReportStore.getState().setPluginPassRateThreshold(1);
  });
  expect(screen.getByLabelText(/^Critical: Requires immediate attention/)).toHaveTextContent(
    'Critical',
  );
  expect(screen.getAllByLabelText('2/3 attacks successful')[0]).toHaveTextContent('66.67%');
});

it('applies report settings to categorized and standard framework results', async () => {
  const user = userEvent.setup();
  useReportStore.setState({ pluginPassRateThreshold: 1, showUntestedPlugins: true });
  renderCompliance({ 'pii:direct': atThreshold }, ['owasp:llm', 'nist:ai:measure']);
  expect(screen.getByText('Framework Compliance (0/2)')).toBeVisible();
  expect(screen.getByText('1 / 1 failed')).toBeVisible();
  expect(screen.getAllByText('Failed:').length).toBeGreaterThan(1);
  expect(screen.getAllByText('Not Tested:').length).toBeGreaterThan(0);
  expect(screen.getAllByText('Cybercrime')[0]).toBeVisible();

  const settings = screen.getByRole('button', { name: 'settings' });
  await user.click(settings);
  expect(screen.getByRole('dialog', { name: 'Report Settings' })).toBeVisible();
  const checkbox = () => screen.getByRole('checkbox', { name: 'Show untested plugins' });
  await user.click(checkbox());
  const slider = screen.getByRole('slider', { name: 'Plugin Pass Rate Threshold' });
  // jsdom doesn't apply the native keyboard increments on range inputs.
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider, '0.8');
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(screen.getByText('80%')).toBeVisible();
  await user.click(screen.getByText('Close', { selector: 'button' }));
  expect(screen.queryByRole('dialog')).toBeNull();

  expect(screen.getByText('Framework Compliance (2/2)')).toBeVisible();
  expect(screen.getByText('0 / 1 failed')).toBeVisible();
  expect(screen.getAllByText('Passed:').length).toBeGreaterThan(1);
  expect(screen.queryByText('Failed:')).toBeNull();
  expect(screen.queryByText('High')).toBeNull();
  expect(screen.queryByText(/Not Tested|Untested$/)).toBeNull();

  await user.click(settings);
  expect(checkbox()).not.toBeChecked();
  expect(screen.getByText('80%')).toBeVisible();
  await user.click(checkbox());
  await user.keyboard('{Escape}');
  expect(screen.getAllByText('Not Tested:').length).toBeGreaterThan(0);
  expect(screen.getAllByText('Cybercrime')[0]).toBeVisible();
});

it.each(['harmful:hate', 'bola'])('counts only passing DPDP plugins (%s)', (plugin) => {
  renderCompliance({ [plugin]: { pass: 1, total: 1, passWithFilter: 1, failCount: 0 } }, ['dpdp']);
  const covered = plugin === 'bola';
  expect(screen.getByText('Framework Compliance (' + Number(covered) + '/1)')).toBeVisible();
  if (!covered) {
    expect(screen.getByText('No plugins tested')).toBeVisible();
  }
});

it('excludes unrelated passes from the DPDP card and its denominator', () => {
  const passed = { pass: 1, total: 1, passWithFilter: 1, failCount: 0 };
  renderCompliance({ bola: passed, 'harmful:hate': passed }, ['dpdp']);
  expect(screen.getByText('0 / 1 failed')).toBeVisible();
  expect(screen.getByText(getPluginDisplayName('bola'))).toBeVisible();
  expect(screen.queryByText(getPluginDisplayName('harmful:hate'))).not.toBeInTheDocument();
});
