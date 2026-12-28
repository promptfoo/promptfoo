import { renderWithProviders } from '@app/utils/testutils';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { expect, onTestFinished } from 'vitest';

export function renderWithLogs(element: React.ReactElement) {
  const router = createMemoryRouter([
    { path: '/', element },
    { path: '/eval/:evalId', element: null },
  ]);
  onTestFinished(() => router.dispose());
  renderWithProviders(<RouterProvider router={router} />);
  return router;
}

export function expectLogFilter(
  router: ReturnType<typeof createMemoryRouter>,
  type: string,
  value: string,
  mode: string | null,
  logicOperator?: 'and',
) {
  const { pathname, search } = router.state.location;
  const params = new URLSearchParams(search);
  expect(pathname).toBe('/eval/scan');
  expect(params.get('mode')).toBe(mode);
  expect(JSON.parse(params.get('filter')!)).toEqual([
    { type, operator: 'equals', value, logicOperator },
  ]);
}
