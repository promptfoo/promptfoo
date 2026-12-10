import { useModelAuditHistoryStore } from '@app/pages/model-audit/stores';
import { mockCallApiRoutes } from '@app/tests/apiMocks';
import {
  expectEmptySetup,
  installation,
  listQuery,
  openViewer,
  resetViewer,
  savedScan,
  setDraft,
} from '@app/tests/modelAudit';
import { act, cleanup, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@app/utils/api');
afterEach(resetViewer);
const history = '/model-audits';
const list = (url: string) => listQuery(url)?.sort === 'createdAt';
const clean = savedScan({ totalChecks: 7, passedChecks: 7 });
const failed = savedScan({
  id: 'scan-abc-2025-12-06T10:30:45',
  name: 'Parser scan',
  hasErrors: true,
  totalChecks: 7,
  passedChecks: 6,
  failedChecks: 1,
  results: { ...clean.results, failed_checks: 1 },
});

it('distinguishes complete, incomplete and failed scans and opens a failure without issue rows', async () => {
  const scans = [
    clean,
    savedScan({ id: 'empty', name: 'Empty', totalChecks: 0, passedChecks: 0 }),
    savedScan({ id: 'partial', name: 'Partial', totalChecks: 7, passedChecks: 4 }),
    failed,
  ];
  mockCallApiRoutes([
    { path: list, response: { scans, total: scans.length }, repeat: true },
    {
      path: (url) => decodeURIComponent(url) === `/model-audit/scans/${failed.id}`,
      response: failed,
    },
  ]);
  const { user, router } = openViewer(history);
  expect(await screen.findByRole('row', { name: /Weights/ })).toHaveTextContent('Clean');
  expect(screen.getByRole('row', { name: /Empty/ })).toHaveTextContent('Incomplete');
  expect(screen.getByRole('row', { name: /Partial/ })).toHaveTextContent('Incomplete');
  const row = screen.getByRole('row', { name: /Parser scan/ });
  expect(row).toHaveTextContent('Issues Found');
  expect(row).toHaveTextContent(/6\s*\/\s*7/);
  await user.click(within(row).getByText('Parser scan'));
  expect(decodeURIComponent(router.state.location.pathname)).toBe(`/model-audit/${failed.id}`);
  expect(await screen.findByRole('heading', { name: 'Parser scan' })).toBeVisible();
  expect(screen.getByText('No issue rows returned')).toBeVisible();
});

it('offers setup when history is empty and clears a draft through the toolbar', async () => {
  mockCallApiRoutes([{ path: list, response: { scans: [], total: 0 } }, installation]);
  setDraft();
  const { user, router } = openViewer(history);
  await screen.findByText('No scan history found');
  expect(screen.getByRole('link', { name: 'New Scan' })).toHaveAttribute(
    'href',
    '/model-audit/setup',
  );
  await user.click(screen.getByRole('button', { name: 'New Scan' }));
  await expectEmptySetup();
  expect(router.state.location.pathname).toBe('/model-audit/setup');
});

it('shows the history request failure instead of the first-scan prompt', async () => {
  mockCallApiRoutes([{ path: list, status: 503 }]);
  openViewer(history);
  expect(await screen.findByText('Failed to fetch historical scans')).toBeVisible();
  expect(screen.getByRole('heading', { name: 'Error loading history' })).toBeVisible();
  expect(screen.queryByText('No scan history found')).not.toBeInTheDocument();
});

it('hides stale rows, cancels the first page on exit and reloads an empty history', async () => {
  useModelAuditHistoryStore.setState({ historicalScans: [clean], totalCount: 0 });
  const api = mockCallApiRoutes([{ path: list, response: { scans: [], total: 0 }, repeat: true }]);
  openViewer(history);
  expect(screen.queryByText('Weights')).not.toBeInTheDocument();
  expect(screen.queryByText('No scan history found')).not.toBeInTheDocument();
  const [url, options] = api.mock.calls[0];
  expect(listQuery(url)).toEqual({ offset: 0, limit: 25, sort: 'createdAt', order: 'desc' });
  cleanup();
  expect(options?.signal?.aborted).toBe(true);

  openViewer(history);
  expect(await screen.findByText('No scan history found')).toBeVisible();
});

it('deletes only the confirmed unnamed scan and stays in history', async () => {
  const remaining = [clean, savedScan({ id: 'one', name: null })];
  const scans = [...remaining, savedScan({ id: 'two', name: null })];
  const api = mockCallApiRoutes([
    { path: list, response: { scans, total: 3 }, repeat: true },
    { method: 'DELETE', path: '/model-audit/scans/two', response: {} },
    { path: list, response: { scans: remaining, total: 2 }, repeat: true },
  ]);
  const { user, router } = openViewer(history);
  await user.click(await screen.findByRole('button', { name: 'Delete Weights' }));
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
  expect(api.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  await user.click(screen.getByRole('button', { name: 'Delete Unnamed scan two' }));
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(screen.queryByText('two')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Delete Unnamed scan one' })).toBeVisible();
  expect(screen.getByText('Weights')).toBeVisible();
  expect(router.state.location.pathname).toBe(history);
  expect(api).toHaveBeenCalledWith(
    '/model-audit/scans/two',
    expect.objectContaining({ method: 'DELETE' }),
  );
});

it.each([
  ['Status', 'hasErrors', 'asc'],
  ['Checks', 'totalChecks', 'desc'],
])(
  'requests a sorted range for %s and remembers the order on return',
  async (column, field, order) => {
    const first = savedScan({ totalChecks: 12 });
    const added = savedScan({ id: 'third', name: 'Upload', hasErrors: true, totalChecks: 1 });
    // A new scan can enter the count between the list and count queries.
    const api = mockCallApiRoutes([
      { path: list, response: { scans: [failed, first], total: 3 }, repeat: true },
    ]);
    const { user, router } = openViewer(history);
    const names = () =>
      screen.getAllByText(/^(Parser scan|Weights|Upload)$/).map((el) => el.textContent);
    await screen.findByText('Parser scan');
    expect(names()).toEqual(['Parser scan', 'Weights']);
    const sorted = {
      path: (url: string) => {
        const query = listQuery(url);
        return query?.sort === field && query.order === order && query.offset === 0;
      },
      response: { scans: [first, failed, added], total: 3 },
      repeat: true,
    };
    mockCallApiRoutes([sorted, installation, sorted]);
    await user.click(screen.getByRole('columnheader', { name: column }));
    expect(api).toHaveBeenCalledTimes(1);
    expect(sorted.path(api.mock.calls[0][0])).toBe(true);
    await user.click(screen.getByRole('button', { name: 'New Scan' }));
    await act(async () => {
      await router.navigate(-1);
    });
    await screen.findByText('Upload');
    expect(names()).toEqual(['Weights', 'Parser scan', 'Upload']);
  },
);
