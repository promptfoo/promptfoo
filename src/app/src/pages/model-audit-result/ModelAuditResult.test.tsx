import { resolveObjectURL } from 'node:buffer';

import { deferred, mockCallApiRoutes } from '@app/tests/apiMocks';
import { captureDownloads } from '@app/tests/downloads';
import {
  expectEmptySetup,
  installation,
  openViewer,
  resetViewer,
  savedScan,
  setDraft,
} from '@app/tests/modelAudit';
import { act, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@app/utils/api');
afterEach(resetViewer);
const detail = '/model-audit/scan-12';
const path = '/model-audit/scans/scan-12';
const sample = savedScan();
const button = (name: string) => screen.getByRole('button', { name });

it('ignores a slow result after navigating to a different scan', async () => {
  const { promise: old, resolve: finish } = deferred<Response>();
  const api = mockCallApiRoutes([
    {
      path: '/model-audit/scans/other',
      response: savedScan({ id: 'other', name: 'Embeddings', hasErrors: true }),
    },
  ]);
  api.mockReturnValueOnce(old);
  const { router } = openViewer(detail);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  const [url, options] = api.mock.calls[0];
  expect(url).toBe(path);
  await act(async () => {
    await router.navigate('/model-audit/other');
  });
  expect(await screen.findByRole('heading', { name: 'Embeddings' })).toBeVisible();
  expect(options?.signal?.aborted).toBe(true);
  await act(async () => finish(Response.json(sample)));
  expect(screen.getByRole('heading', { name: 'Embeddings' })).toBeVisible();
  expect(document.querySelector('.lucide-triangle-alert')).toBeInTheDocument();
  expect(screen.queryByText('Weights')).not.toBeInTheDocument();
  expect(document.title).toContain('Embeddings');
});

it.each([
  [404, 'Scan not found'],
  [503, 'Failed to fetch scan'],
] as const)('offers a fresh scan after HTTP %s', async (status, message) => {
  mockCallApiRoutes([{ path, status }, installation]);
  setDraft();
  const { user, router } = openViewer(detail);
  expect(await screen.findByRole('alert')).toHaveTextContent(message);
  expect(screen.getByRole('link', { name: 'Back to History' })).toHaveAttribute(
    'href',
    '/model-audits',
  );
  await user.click(screen.getByRole('link', { name: 'New Scan' }));
  await expectEmptySetup();
  expect(router.state.location.pathname).toBe('/model-audit/setup');
});

it('renders saved counts and attributes the findings to the scanned file', async () => {
  const file = '/models/head.pkl';
  const scan = savedScan({
    name: null,
    author: 'Kai',
    totalChecks: 8,
    passedChecks: 6,
    failedChecks: 2,
    results: {
      ...sample.results,
      total_checks: 3,
      passed_checks: 1,
      failed_checks: 1,
      scannedFilesList: [file, '/models/config.yaml'],
      issues: [
        { severity: 'error', message: 'Unsafe deserialization', location: file + ' (pos 0)' },
        { severity: 'critical', message: 'Code execution', details: { files: [file] } },
        { severity: 'warning', message: 'No signature', details: { path: file } },
      ],
    },
    metadata: { originalPaths: ['/models/'] },
  });
  mockCallApiRoutes([{ path, response: scan }]);
  const { user } = openViewer(detail);
  expect(await screen.findByRole('heading', { name: 'Model Security Scan' })).toBeVisible();
  for (const text of [
    'Kai',
    '/models/weights.npz',
    'Total: 8',
    'Passed: 6',
    'Failed: 2',
    'Code execution',
  ]) {
    expect(screen.getByText(text)).toBeVisible();
  }
  expect(screen.getByText('Critical').parentElement).toHaveTextContent(/^2\s*Critical$/);
  expect(screen.getByText('Warning').parentElement).toHaveTextContent(/^1\s*Warning$/);
  expect(screen.getByRole('link', { name: 'Back to History' })).toHaveAttribute(
    'href',
    '/model-audits',
  );
  await user.click(button('Files'));
  const dialog = within(screen.getByRole('dialog', { name: 'Scanned Files' }));
  expect(dialog.getByText(file).parentElement).toHaveTextContent(/2 critical, 1 warning/);
  expect(dialog.getByText('/models/config.yaml').parentElement).not.toHaveTextContent('critical');
  expect(dialog.queryByText('/models/')).not.toBeInTheDocument();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

it('downloads the full results of the opened scan as JSON', async () => {
  const scan = savedScan({
    totalChecks: 1,
    passedChecks: 1,
    results: {
      ...sample.results,
      issues: [
        { severity: 'info', message: 'Report' },
        { severity: 'debug', message: 'Trace' },
      ],
    },
  });
  mockCallApiRoutes([{ path, response: scan }]);
  const files = captureDownloads();
  const { user } = openViewer(detail);
  await user.click(await screen.findByRole('button', { name: 'Actions' }));
  expect(document.querySelector('.lucide-circle-check-big')).toBeInTheDocument();
  await user.click(screen.getByRole('menuitem', { name: 'Download JSON' }));
  expect(files).toMatchObject([{ name: 'model-audit-scan-12.json' }]);
  const { blob, url } = files[0];
  expect(blob?.type).toBe('application/json');
  expect(JSON.parse(await blob!.text())).toEqual(scan.results);
  expect(resolveObjectURL(url)).toBeUndefined();
});

it('waits for a successful deletion before returning to history', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const api = mockCallApiRoutes([
    { path, response: sample },
    { path, method: 'DELETE', status: 503 },
    { path, method: 'DELETE', response: {} },
    { path: /^\/model-audit\/scans\?/, response: { total: 0, scans: [] } },
  ]);
  const { user, router } = openViewer(detail);
  await user.click(await screen.findByRole('button', { name: 'Actions' }));
  await user.click(screen.getByRole('menuitem', { name: 'Delete Scan' }));
  expect(screen.getByRole('dialog', { name: 'Delete Scan?' })).toBeVisible();
  expect(api.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  await act(() => user.click(button('Delete')));
  expect(router.state.location.pathname).toBe(detail);
  await act(() => user.click(button('Delete')));
  expect(router.state.location.pathname).toBe('/model-audits');
  expect(screen.getByText('No scan history found')).toBeVisible();
});

it('deleting the latest scan uses its actual ID without redirecting a different scan', async () => {
  const { promise, resolve } = deferred<Response>();
  const api = mockCallApiRoutes([
    { path: '/model-audit/scans/latest', response: sample },
    { path: '/model-audit/scans/other', response: savedScan({ id: 'other', name: 'Other scan' }) },
  ]);
  const { router, user } = openViewer('/model-audit/latest');
  await user.click(await screen.findByRole('button', { name: 'Actions' }));
  await user.click(screen.getByRole('menuitem', { name: 'Delete Scan' }));
  api.mockReturnValueOnce(promise);
  await user.click(button('Delete'));
  expect(api.mock.lastCall?.[0]).toBe(path);
  await act(async () => {
    await router.navigate('/model-audit/other');
  });
  await act(async () => resolve(Response.json({})));
  expect(router.state.location.pathname).toBe('/model-audit/other');
  expect(await screen.findByRole('heading', { name: 'Other scan' })).toBeVisible();
});
