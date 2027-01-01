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
import { screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@app/utils/api');
afterEach(resetViewer);
const latest = '/model-audit';
function latestRequest(url: string) {
  const query = listQuery(url);
  return (
    query?.limit === 1 && query.offset === 0 && query.sort === 'createdAt' && query.order === 'desc'
  );
}

it('retries the newest-scan request and shows the saved checks and original input paths', async () => {
  const scan = savedScan({
    name: null,
    totalChecks: 3,
    passedChecks: 2,
    failedChecks: 1,
    metadata: { originalPaths: ['/inputs/', 'tokenizer.json'] },
    results: {
      ...savedScan().results,
      checks: [{ name: 'Pickle', status: 'failed', message: 'Disallowed opcode' }],
    },
  });
  mockCallApiRoutes([
    { path: latestRequest, status: 503 },
    { path: latestRequest, response: { scans: [scan] } },
  ]);
  const { user } = openViewer(latest);
  expect(screen.queryByText('No Model Scans Yet')).not.toBeInTheDocument();
  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to fetch latest scan');
  expect(screen.getByRole('link', { name: 'View History' })).toHaveAttribute(
    'href',
    '/model-audits',
  );
  await user.click(screen.getByRole('button', { name: 'Try Again' }));
  expect(await screen.findByRole('heading', { name: 'Latest Scan Results' })).toBeVisible();
  for (const text of [
    '/models/weights.npz',
    'Total: 3',
    'Passed: 2',
    'Failed: 1',
    'Disallowed opcode',
    'No issue rows returned',
  ]) {
    expect(screen.getByText(text)).toBeVisible();
  }
  expect(screen.getByRole('link', { name: 'History' })).toHaveAttribute('href', '/model-audits');
  await user.click(screen.getByRole('button', { name: 'Files' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Scanned Files' }));
  expect(dialog.getByText('/inputs/').parentElement).toHaveTextContent('directory');
  expect(dialog.getByText('tokenizer.json').parentElement).toHaveTextContent('file');
});

it.each([
  { response: { scans: [savedScan()] }, title: 'Weights', action: 'New Scan' },
  { response: { scans: [] }, title: 'No Model Scans Yet', action: 'Run Your First Scan' },
  { status: 500, title: 'Unable to load latest scan', action: 'Go to Setup' },
])('starts with an empty draft through $action', async ({ title, action, ...route }) => {
  setDraft();
  mockCallApiRoutes([{ path: latestRequest, ...route }, installation]);
  const { user, router } = openViewer(latest);
  expect(await screen.findByRole('heading', { name: title })).toBeVisible();
  await user.click(screen.getByRole('link', { name: action }));
  await expectEmptySetup();
  expect(router.state.location.pathname).toBe('/model-audit/setup');
});
