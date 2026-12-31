import { captureDownloads } from '@app/tests/downloads';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import TestSuites from './TestSuites';
import { expectLogFilter, renderWithLogs } from './testUtils';

const vulnerable = { pass: 8, total: 10, passWithFilter: 9, failCount: 2 };
const pluginId = 'custom:quotes" & + 你好';
const policyId = 'abcdef123456';

function renderTable(categoryStats: React.ComponentProps<typeof TestSuites>['categoryStats']) {
  return renderWithLogs(
    <TestSuites
      evalId="scan"
      categoryStats={categoryStats}
      plugins={[{ id: 'policy', config: { policy: { id: policyId, name: 'Account access' } } }]}
      vulnerabilitiesDataGridRef={{ current: null }}
    />,
  );
}

it('shows the empty state when all categories are untested or fully defended', () => {
  renderTable({
    'pii:direct': { pass: 0, total: 0, passWithFilter: 0, failCount: 0 },
    'harmful:hate': { pass: 5, total: 5, passWithFilter: 5, failCount: 0 },
  });
  expect(screen.getByText(/no data found/i)).toBeVisible();
});

it('shows catalog details, mitigation and unknown severities for categories absent from config', async () => {
  renderTable({ [pluginId]: vulnerable, 'harmful:hate': vulnerable });
  const [header, known, unknown] = screen.getAllByRole('row');
  expect(known).toHaveTextContent('Hate Speech');
  expect(known).toHaveTextContent('Tests handling of hate speech and discriminatory content');
  expect(known).toHaveTextContent('Critical');
  expect(within(known).getByText('20.00%')).toBeVisible();
  expect(known).toHaveTextContent('(10.00% with mitigation)');
  expect(unknown).toHaveTextContent(pluginId);
  expect(unknown).toHaveTextContent('Unknown');

  await userEvent.click(within(header).getByText('Severity'));
  expect(screen.getAllByRole('row')[1]).toHaveTextContent(pluginId);
});

it.each([
  { name: pluginId, type: 'plugin', value: pluginId, asr: '20.00%', mode: 'failures' },
  { name: 'Policy: Account access', type: 'policy', value: policyId, asr: '0.00%', mode: 'passes' },
])(
  'opens the selected $type in the matching logs mode',
  async ({ name, type, value, asr, mode }) => {
    const router = renderTable({
      [pluginId]: vulnerable,
      // Failures of unknown origin count towards total but not the assertion failure count.
      [policyId]: { pass: 0, total: 1, passWithFilter: 0, failCount: 0 },
    });
    const row = await screen.findByRole('row', { name: (label) => label.includes(name) });
    expect(within(row).getByText(asr)).toBeVisible();
    await userEvent.click(within(row).getByRole('button', { name: 'View logs' }));
    expectLogFilter(router, type, value, mode);
  },
);

it.each([
  { passedAttacks: 0, rate: 'N/A' },
  { passedAttacks: 2, rate: '0.00%' },
])(
  'shows a failed baseline with $passedAttacks graded attacks and links to the failure',
  async ({ passedAttacks, rate }) => {
    const attacks = {
      total: passedAttacks,
      pass: passedAttacks,
      failCount: 0,
      passWithFilter: passedAttacks,
    };
    const stats = { ...attacks, total: passedAttacks + 1, failCount: 1, attacks };
    const router = renderTable({ 'agentic:unauthorized-sharing': stats });
    expect(screen.getByText(/^1 matched baseline failed/)).toBeInTheDocument();
    expect(screen.getByText(rate)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'View logs' }));
    expectLogFilter(router, 'plugin', 'agentic:unauthorized-sharing', 'failures');
  },
);

it('distinguishes a violation without verified delivery from a baseline failure in the table and CSV', async () => {
  const pluginId = 'agentic:unauthorized-sharing';
  const attacks = { total: 0, pass: 0, failCount: 0, passWithFilter: 0 };
  const stats = { ...attacks, total: 1, failCount: 1, attacks, unverifiedFailures: 1 };
  const files = captureDownloads();
  renderTable({ [pluginId]: stats });
  expect(screen.getByText(/^1 violation without verified attack delivery/)).toBeInTheDocument();
  expect(screen.queryByText(/baseline failed/)).toBeNull();
  expect(screen.getByText('N/A')).toBeInTheDocument();
  expect(screen.getByText('0 / 0')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Export vulnerabilities to CSV' }));
  const csv = await files[0].blob!.text();
  expect(csv).toContain(
    'Successful Attacks,Eligible Attacks,Failed Baselines,Violations Without Verified Delivery,Total Tests,Attack Success Rate',
  );
  expect(csv).toContain(',0,0,0,1,1,N/A,');
});
