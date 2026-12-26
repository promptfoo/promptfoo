import { deferred, getCallApiMock, resetCallApiMock } from '@app/tests/apiMocks';
import { renderWithProviders } from '@app/utils/testutils';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, expect, it, vi } from 'vitest';
import { useModelAuditConfigStore } from '../model-audit/stores';
import ModelAuditSetupPage from './page';

import type { ScanOptions } from '../model-audit/ModelAudit.types';

vi.mock('@app/utils/api');

const api = getCallApiMock();
const storageKey = 'model-audit-config-store';
const ready = () => Response.json({ installed: true, cwd: '/models' });
const catalog = (id: string) =>
  Response.json({ scanners: [{ id, class: 'FileScanner', description: 'Checks files' }] });
const completed = () =>
  Response.json({ persisted: false, issues: [], scannedFilesList: ['/models/weights.pkl'] });
const button = (name: string) => screen.getByRole('button', { name });
const storedPreferences = () => JSON.parse(localStorage.getItem(storageKey)!).state;

function posted(endpoint: string) {
  return api.mock.calls
    .filter(([url]) => url === endpoint)
    .map(([, request]) => {
      expect(request?.method).toBe('POST');
      expect(new Headers(request?.headers).get('Content-Type')).toBe('application/json');
      return JSON.parse(request?.body as string);
    });
}

function setupPage(reactStrictMode = false) {
  const user = userEvent.setup();
  renderWithProviders(
    <MemoryRouter>
      <ModelAuditSetupPage />
    </MemoryRouter>,
    { reactStrictMode },
  );
  return {
    user,
    openOptions: () => user.click(button('Advanced Options')),
    cancel: () => user.click(button('Cancel')),
  };
}

beforeEach(() => {
  useModelAuditConfigStore.setState(useModelAuditConfigStore.getInitialState());
  resetCallApiMock();
});

it('rechecks a missing installation and enables scanning for the selected model', async () => {
  api
    .mockRejectedValueOnce(new Error('Network error'))
    .mockResolvedValueOnce(Response.json({ installed: false }))
    .mockResolvedValueOnce(ready());
  useModelAuditConfigStore.getState().setPaths([{ path: '/a', name: 'a', type: 'file' }]);
  const { user } = setupPage(true);
  expect(api).toHaveBeenCalledTimes(1);
  expect(screen.getByText('Checking...')).toBeInTheDocument();
  expect(button('Checking Installation...')).toBeDisabled();
  expect(await screen.findByText('Network error')).toBeVisible();
  expect(button('ModelAudit Not Installed')).toBeDisabled();
  await user.click(button('Check Again'));
  expect(screen.queryByText('Network error')).not.toBeInTheDocument();
  expect(await screen.findByText('Not Installed')).toBeInTheDocument();
  expect(button('ModelAudit Not Installed')).toBeDisabled();
  expect(screen.getByRole('link', { name: 'Python requirements on PyPI' })).toHaveAttribute(
    'href',
    'https://pypi.org/project/modelaudit/',
  );
  expect(screen.getByRole('link', { name: 'installation guide' })).toHaveAttribute(
    'href',
    'https://www.promptfoo.dev/docs/model-audit/#installation',
  );
  const command = screen.getByRole('region', { name: 'Installation command' });
  expect(command).toHaveTextContent('pip install modelaudit');
  await user.click(within(command).getByRole('button', { name: 'Copy installation command' }));
  expect(await navigator.clipboard.readText()).toBe('pip install modelaudit');
  await user.click(button('Check installation again'));
  expect(await screen.findByText('Ready')).toBeInTheDocument();
  expect(screen.getByText('/models')).toBeVisible();
  expect(button('Start Security Scan')).toBeEnabled();
  expect(api.mock.calls.map(([url]) => url)).toEqual(Array(3).fill('/model-audit/check-installed'));
});

it('scans the retained directory when two models share a name and can reuse its recent path', async () => {
  const model = { name: 'models', type: 'directory' };
  const resolved = () => Response.json({ exists: true, ...model });
  api
    .mockResolvedValueOnce(ready())
    .mockResolvedValueOnce(resolved())
    .mockResolvedValueOnce(Response.json({ exists: true, type: 'file' }))
    .mockResolvedValueOnce(completed())
    .mockResolvedValueOnce(resolved());
  const { user } = setupPage();
  const input = screen.getByLabelText('Add model path');
  await user.type(input, ' . ');
  await user.click(button('Add'));
  expect(input).toHaveValue('');
  await user.type(input, '/backup/models{Enter}');
  await user.click(screen.getAllByRole('button', { name: 'Remove models' })[1]);
  await user.click(button('Start Security Scan'));
  expect(posted('/model-audit/scan')).toEqual([
    {
      paths: ['.'],
      options: { timeout: 3600, blacklist: [], scanners: [], excludeScanner: [] },
    },
  ]);
  expect(storedPreferences().recentScans).toMatchObject([{ paths: [{ path: '.', ...model }] }]);

  await user.click(button('Remove models'));
  expect(button('Start Security Scan')).toBeDisabled();
  await user.click(button('models'));
  expect(posted('/model-audit/check-path')).toEqual([
    { path: '.' },
    { path: '/backup/models' },
    { path: '.' },
  ]);
  await user.click(button('Clear All'));
  expect(screen.queryByRole('button', { name: 'models' })).not.toBeInTheDocument();
  expect(storedPreferences().recentScans).toEqual([]);
  expect(button('Remove models')).toBeVisible();
});

it('warns about unresolved paths and remembers them only when the scan succeeds', async () => {
  const paths = [
    { path: '/models/weights/', type: 'directory', name: 'weights' },
    { path: '/models/a.pkl', type: 'file', name: 'a.pkl' },
    { path: '/models/b.pkl', type: 'file', name: 'b.pkl' },
  ];
  api
    .mockResolvedValueOnce(ready())
    .mockResolvedValueOnce(Response.json({ exists: false }))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(
      Response.json({ error: 'Path does not exist: /models/weights/' }, { status: 400 }),
    )
    .mockResolvedValueOnce(completed());
  const { user } = setupPage();
  const input = screen.getByLabelText('Add model path');
  async function add(path: string, warning: RegExp) {
    await user.type(input, path + '{Enter}');
    expect(input).toHaveValue('');
    expect(screen.getByText(warning)).toBeVisible();
  }
  await add(paths[0].path, /does not exist/);
  await add(paths[1].path, /failed to check path/i);
  await add(paths[2].path, /does not exist/);
  await user.click(button('Start Security Scan'));
  await screen.findAllByText('Path does not exist: /models/weights/');
  expect(storedPreferences().recentScans).toEqual([]);
  await user.click(button('Start Security Scan'));
  const expected = { paths: paths.map(({ path }) => path) };
  expect(posted('/model-audit/scan')).toMatchObject([expected, expected]);
  expect(storedPreferences().recentScans).toMatchObject([{ paths }]);
});

async function editPreferences(options: ScanOptions, scannerCatalog: Response) {
  const path = '/models/model.pkl';
  useModelAuditConfigStore.getState().setPaths([
    { path: '/previous', name: 'previous', type: 'directory' },
    { path, name: 'model.pkl', type: 'file' },
  ]);
  localStorage.setItem(storageKey, JSON.stringify({ version: 1, state: { scanOptions: options } }));
  api
    .mockResolvedValueOnce(ready())
    .mockResolvedValueOnce(scannerCatalog)
    .mockResolvedValueOnce(completed());
  const { user, openOptions } = setupPage();
  await screen.findByText('Ready');
  expect(api).not.toHaveBeenCalledWith('/model-audit/scanners');
  await openOptions();
  expect(api).toHaveBeenCalledWith('/model-audit/scanners');

  async function submit(expected: ScanOptions) {
    await user.click(button('Save Options'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(storedPreferences().scanOptions).toEqual(expected);
    await user.click(button('Remove previous'));
    await user.click(button('Start Security Scan'));
    expect(await screen.findByRole('heading', { name: 'Scan Results' })).toBeVisible();
    expect(posted('/model-audit/scan')).toEqual([{ paths: [path], options: expected }]);
  }

  return { user, submit };
}

it('loads saved preferences, applies a scanner choice and submits them with the model path', async () => {
  const { user, submit } = await editPreferences(
    { timeout: 120, maxSize: '500MB', strict: true, blacklist: ['old', 'keep'] },
    catalog('pickle'),
  );
  const timeout = screen.getByRole('spinbutton');
  const size = screen.getByDisplayValue('500MB');
  const strict = screen.getByRole('switch', { name: 'Strict Mode' });
  expect(strict).toBeChecked();
  expect(timeout).toHaveValue(120);
  await user.clear(timeout);
  expect(timeout).toHaveValue(null);
  await user.type(timeout, '5400');
  await user.clear(size);
  await user.type(size, '1.5TB');
  await user.click(strict);
  await user.click(button('Remove old'));
  const input = screen.getByLabelText('Add pattern');
  await user.type(input, '  {Enter}');
  const add = within(screen.getByRole('dialog')).getByRole('button', { name: 'Add' });
  expect(add).toBeDisabled();
  await user.type(input, 'model.* ');
  await user.click(add);
  expect(input).toHaveValue('');
  await user.click(screen.getByRole('checkbox', { name: 'Only run pickle' }));
  await submit({
    timeout: 5400,
    maxSize: '1.5TB',
    strict: false,
    blacklist: ['keep', 'model.*'],
    scanners: ['pickle'],
    excludeScanner: [],
  });

  await user.click(button('Files'));
  expect(within(screen.getByRole('dialog')).getByText('/models/weights.pkl')).toBeInTheDocument();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

it('finds matching scanners and saves only the chosen inclusions and exclusions', async () => {
  const scanners = [
    { id: 'archive', class: 'ZipScanner', description: 'Reads zipped files' },
    { id: 'rar', class: 'ArchiveScanner', description: 'Checks RAR files' },
    { id: 'tar', class: 'TarScanner', description: 'Checks tape archives' },
    { id: 'pickle', class: 'PickleScanner', description: 'Checks Python objects' },
  ];
  const { user, submit } = await editPreferences(
    {
      timeout: 120,
      blacklist: ['restricted'],
      scanners: ['archive', 'rar'],
      excludeScanner: ['tar', 'pickle'],
    },
    Response.json({ scanners }),
  );
  const timeout = screen.getByRole('spinbutton');
  await user.clear(timeout);
  await user.tab();
  expect(timeout).toHaveValue(3600);
  const checkbox = (name: string) => screen.getByRole('checkbox', { name });
  const filter = screen.getByRole('textbox', { name: 'Filter scanners' });
  await user.type(filter, ' CHIV ');
  expect(checkbox('Only run archive')).toBeInTheDocument();
  expect(checkbox('Only run rar')).toBeInTheDocument();
  expect(checkbox('Only run tar')).toBeInTheDocument();
  expect(screen.queryByRole('checkbox', { name: 'Only run pickle' })).not.toBeInTheDocument();
  await user.type(filter, 'missing');
  expect(screen.getByText(/No scanners match/)).toBeInTheDocument();
  expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
  await user.clear(filter);
  const only = checkbox('Only run pickle');
  const exclude = checkbox('Exclude pickle');
  expect(exclude).toBeChecked();
  await user.click(exclude);
  expect(exclude).not.toBeChecked();
  await user.click(exclude);
  await user.click(only);
  expect(exclude).not.toBeChecked();
  expect(only).toBeChecked();
  await user.click(exclude);
  expect(only).not.toBeChecked();
  await user.click(checkbox('Only run rar'));
  await submit({
    timeout: 3600,
    blacklist: ['restricted'],
    scanners: ['archive'],
    excludeScanner: ['tar', 'pickle'],
  });
});

it('discards edits on cancel and ignores an outdated catalog after reopening', async () => {
  const { promise: first, resolve: finishFirst } = deferred<Response>();
  api
    .mockResolvedValueOnce(ready())
    .mockReturnValueOnce(first)
    .mockResolvedValueOnce(catalog('onnx'));
  const { user, openOptions, cancel } = setupPage();
  await openOptions();
  expect(screen.getByText('Loading scanners...')).toBeInTheDocument();
  const strict = screen.getByRole('switch', { name: 'Strict Mode' });
  await user.click(strict);
  expect(strict).toBeChecked();
  await cancel();
  await openOptions();
  expect(screen.getByRole('switch', { name: 'Strict Mode' })).not.toBeChecked();
  await screen.findByRole('checkbox', { name: 'Only run onnx' });

  await act(async () => finishFirst(catalog('outdated')));
  expect(screen.getByRole('checkbox', { name: 'Only run onnx' })).toBeInTheDocument();
  expect(screen.queryByRole('checkbox', { name: 'Only run outdated' })).not.toBeInTheDocument();
});

it('shows the server error, retries on reopen and drops stale entries on a malformed refresh', async () => {
  api
    .mockResolvedValueOnce(ready())
    .mockResolvedValueOnce(Response.json({ error: 'Catalog unavailable' }, { status: 503 }))
    .mockResolvedValueOnce(catalog('pickle'))
    .mockResolvedValueOnce(Response.json({ scanners: 'invalid' }));
  const { openOptions, cancel } = setupPage();
  await openOptions();
  expect(await screen.findByText('Catalog unavailable')).toBeInTheDocument();
  await cancel();
  await openOptions();
  expect(await screen.findByRole('checkbox', { name: 'Only run pickle' })).toBeInTheDocument();
  expect(screen.queryByText('Catalog unavailable')).not.toBeInTheDocument();
  await cancel();
  await openOptions();
  await waitFor(() => expect(screen.queryByText('Loading scanners...')).not.toBeInTheDocument());
  expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
});

it.each([
  [
    'Unable to load scanner catalog',
    () => Promise.resolve(new Response('Bad gateway', { status: 502 })),
  ],
  ['Network failure', () => Promise.reject(new Error('Network failure'))],
  ['Unable to load scanners', () => Promise.reject('unexpected rejection')],
] as const)('reports catalog failure as %s', async (message, fail) => {
  api.mockResolvedValueOnce(ready()).mockImplementationOnce(fail);
  const { openOptions } = setupPage();
  await openOptions();
  expect(await screen.findByText(message)).toBeInTheDocument();
});
