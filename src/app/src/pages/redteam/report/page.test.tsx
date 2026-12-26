import LoginPage from '@app/pages/login';
import { useUserStore } from '@app/stores/userStore';
import { deferred } from '@app/tests/apiMocks';
import { mockBrowserProperty } from '@app/tests/browserMocks';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createBrowserRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ReportPage from './page';

vi.mock('./components/Report', () => ({
  default: ({ evalId }: { evalId: string }) => <h1 data-id={evalId}>Selected report</h1>,
}));
vi.mock('./components/ReportIndex', () => ({ default: () => <h1>All reports</h1> }));

const email = 'reader@example.com';
let router: ReturnType<typeof createBrowserRouter>;

function visit(path: string) {
  window.history.replaceState(null, '', path);
  router = createBrowserRouter([
    { path: '/reports', element: <ReportPage /> },
    { path: '/login', element: <LoginPage /> },
  ]);
  render(<RouterProvider router={router} />);
}

beforeEach(() => useUserStore.setState(useUserStore.getInitialState()));

afterEach(() => {
  router.dispose();
  window.history.replaceState(null, '', '/');
});

it('follows same-page selection and clearing of the report ID', async () => {
  useUserStore.setState({ email });
  visit('/reports');
  await screen.findByText('All reports');
  await act(() => router.navigate('/reports?evalId=custom-id!'));
  expect(await screen.findByText('Selected report')).toHaveAttribute('data-id', 'custom-id!');
  await act(() => router.navigate('/reports?evalId=next'));
  expect(screen.getByText('Selected report')).toHaveAttribute('data-id', 'next');
  expect(screen.queryByText('All reports')).not.toBeInTheDocument();
  await act(() => router.navigate('/reports?evalId='));
  await screen.findByText('All reports');
  expect(screen.queryByText('Selected report')).not.toBeInTheDocument();
});

it('waits for the email lookup and takes a signed-out visitor through login back to the requested report', async () => {
  const { promise: lookup, resolve: complete } = deferred<void>();
  mockBrowserProperty(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href).pathname;
    if (url === '/api/user/email') {
      await lookup;
      return Response.json({ email: null });
    }
    if (url === '/api/user/login') {
      return Response.json({ user: { email } });
    }
    throw new Error('Unexpected request: ' + url);
  });
  const user = userEvent.setup();
  const path = '/reports?evalId=original&view=table';
  visit(path);
  expect(screen.getByText(/waiting for report data/i)).toBeInTheDocument();
  expect(screen.queryByText('Selected report')).not.toBeInTheDocument();
  await act(async () => {
    complete();
  });
  await screen.findByRole('heading', { name: 'View Report' });
  expect(window.location.pathname).toBe('/login');
  await user.type(screen.getByLabelText('API Key'), 'key');
  await user.click(screen.getByRole('button', { name: /sign in/i }));
  await screen.findByText('Selected report');
  expect(window.location.pathname + window.location.search).toBe(path);
});
