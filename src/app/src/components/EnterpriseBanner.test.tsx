import { mockCallApiRoutes, resetCallApiMock } from '@app/tests/apiMocks';
import { render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import EnterpriseBanner from './EnterpriseBanner';

vi.mock('@app/utils/api', () => ({ callApi: vi.fn() }));
const path = '/results/share/check-domain?id=local';
const banner = /You're using the community edition/i;

it('shows the enterprise link for a local eval and hides it when switching to cloud', async () => {
  const api = mockCallApiRoutes([
    { path, response: { isCloudEnabled: false } },
    {
      path: '/results/share/check-domain?id=shared%2Feval%3F%231%262',
      response: { isCloudEnabled: true },
    },
  ]);
  const { rerender } = render(<EnterpriseBanner evalId="local" />);
  expect(screen.queryByText(banner)).toBeNull();
  expect(await screen.findByText(banner)).toBeVisible();
  expect(screen.getByRole('link', { name: 'Promptfoo Enterprise' })).toHaveAttribute(
    'href',
    'https://www.promptfoo.dev/docs/enterprise/',
  );
  rerender(<EnterpriseBanner evalId="shared/eval?#1&2" />);
  await waitFor(() => expect(screen.queryByText(banner)).toBeNull());
  expect(api).toHaveBeenCalledTimes(2);
});

it('defaults to community without a request if there is no eval ID', () => {
  const api = resetCallApiMock();
  render(<EnterpriseBanner />);
  expect(screen.getByText(banner)).toBeVisible();
  expect(api).not.toHaveBeenCalled();
});

it.each([
  { failure: 'HTTP error', route: { status: 500, response: { isCloudEnabled: true } } },
  { failure: 'transport error', route: { rejectWith: new Error('offline') } },
])('defaults to community after a $failure', async ({ route }) => {
  const api = mockCallApiRoutes([{ path, ...route }]);
  render(<EnterpriseBanner evalId="local" />);
  expect(await screen.findByText(banner)).toBeVisible();
  expect(api).toHaveBeenCalledExactlyOnceWith(path);
});
