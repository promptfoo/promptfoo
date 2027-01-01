import { mockCallApiRoutes } from '@app/tests/apiMocks';
import { renderWithProviders } from '@app/utils/testutils';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { expect, it, vi } from 'vitest';
import ReportIndex from './ReportIndex';

vi.mock('@app/utils/api');

async function renderIndex() {
  mockCallApiRoutes([
    {
      path: '/results?type=redteam&includeProviders=true',
      response: {
        data: [
          {
            evalId: 'old',
            description: 'First scan',
            providers: [{ id: 'provider:legacy', label: null }],
            createdAt: Date.UTC(2025, 2, 10),
          },
          {
            evalId: 'new',
            description: 'Access scan',
            providers: [{ id: 'provider:api', label: 'Bank API' }],
            createdAt: Date.UTC(2025, 4, 20),
            passRate: 75,
            attackSuccessRate: 25,
            numTests: 12,
          },
          { evalId: 'missing', description: '', providers: [], createdAt: Date.UTC(2025, 1, 5) },
        ],
      },
    },
  ]);
  const router = createMemoryRouter(
    [
      { path: '/reports', element: <ReportIndex /> },
      { path: '/eval/:evalId', element: null },
    ],
    { initialEntries: ['/reports'] },
  );
  renderWithProviders(<RouterProvider router={router} />);
  await screen.findByRole('link', { name: 'Access scan' });
  return router;
}

it('lists recent reports first with scan metrics, provider fallbacks and a column selector', async () => {
  await renderIndex();
  const [, latest, older, missing] = screen.getAllByRole('row');
  expect(within(latest).getByRole('link', { name: 'Access scan' })).toHaveAttribute(
    'href',
    '/reports?evalId=new',
  );
  expect(within(latest).getByText('Bank API')).toBeVisible();
  expect(within(latest).getByText(/May .*2025/)).toBeVisible();
  expect(within(latest).getByText('25.00%')).toBeVisible();
  expect(within(latest).getByText('12')).toBeVisible();
  expect(within(older).getByText('provider:legacy')).toBeVisible();
  expect(within(missing).getByText('No target')).toBeVisible();
  expect(within(missing).getByRole('link', { name: 'Untitled Evaluation' })).toBeVisible();
  expect(screen.getByRole('button', { name: /columns/i })).toBeVisible();
});

it('opens the selected report from the row or description and its evaluation from the ID', async () => {
  const router = await renderIndex();
  await userEvent.click(screen.getByText('provider:legacy'));
  expect(router.state.location).toMatchObject({ pathname: '/reports', search: '?evalId=old' });
  await userEvent.click(screen.getByRole('link', { name: 'Access scan' }));
  expect(router.state.location).toMatchObject({ pathname: '/reports', search: '?evalId=new' });
  await userEvent.click(screen.getByRole('link', { name: 'old' }));
  expect(router.state.location).toMatchObject({ pathname: '/eval/old', search: '' });
});
