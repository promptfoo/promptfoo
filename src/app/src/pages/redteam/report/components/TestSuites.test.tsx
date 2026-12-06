import { renderWithProviders } from '@app/utils/testutils';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { expect, it } from 'vitest';
import TestSuites from './TestSuites';

const vulnerable = { pass: 8, total: 10, passWithFilter: 9, failCount: 2 };
const pluginId = 'custom:quotes" & + 你好';
const policyId = 'abcdef123456';

function renderTable(categoryStats: React.ComponentProps<typeof TestSuites>['categoryStats']) {
  const router = createMemoryRouter([
    {
      path: '/',
      element: (
        <TestSuites
          evalId="scan"
          categoryStats={categoryStats}
          plugins={[{ id: 'policy', config: { policy: { id: policyId, name: 'Account access' } } }]}
          vulnerabilitiesDataGridRef={{ current: null }}
        />
      ),
    },
    { path: '/eval/:evalId', element: null },
  ]);
  renderWithProviders(<RouterProvider router={router} />);
  return router;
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
    const { pathname, search } = router.state.location;
    const params = new URLSearchParams(search);
    expect(pathname).toBe('/eval/scan');
    expect(params.get('mode')).toBe(mode);
    expect(JSON.parse(params.get('filter')!)).toEqual([{ type, value, operator: 'equals' }]);
  },
);
