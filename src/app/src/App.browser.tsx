/// <reference types="@vitest/browser/matchers" />

import './index.css';

import { act, cleanup, render } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterAll, afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { page } from 'vitest/browser';
import App from './App';
import { useFilterMode } from './pages/eval/components/FilterModeProvider';
import { useSetupState } from './pages/redteam/setup/hooks/useSetupState';
import { createAppRoutes } from './routes';
import useApiConfig from './stores/apiConfig';
import { useUserStore } from './stores/userStore';
import { savedScan } from './tests/modelAudit';
import { renderWithProviders } from './utils/testutils';

const capture = vi.hoisted(() => {
  vi.stubEnv('VITE_PUBLIC_BASENAME', '/promptfoo');
  vi.stubEnv('VITE_PROMPTFOO_LAUNCHER', '');
  vi.stubEnv('VITE_PROMPTFOO_DISABLE_TELEMETRY', 'false');
  vi.stubEnv('VITE_POSTHOG_KEY', 'test');
  return vi.fn();
});

vi.mock('./components/telemetryClient', () => ({
  default: {
    init: (_key: string, config: { loaded: () => void }) => config.loaded(),
    identify: vi.fn(),
    set_config: vi.fn(),
    capture,
  },
}));
vi.mock('./pages/eval/components/Eval', () => ({
  default: function Eval({ fetchId }: { fetchId: string | null }) {
    const { filterMode } = useFilterMode();
    const label = fetchId === null ? 'Latest eval' : `Eval ${fetchId}`;
    return <h1>{`${label} (${filterMode})`}</h1>;
  },
}));

const original = { state: history.state, href: location.href };
const requests: URL[] = [];
const library = '/promptfoo/api/blobs/library';
const report = '/promptfoo/api/results/example';
const responses: Record<string, unknown> = {
  [library]: { success: true, data: { items: [], total: 0, hasMore: false } },
  [report]: {
    data: {
      version: 4,
      config: { redteam: {} },
      prompts: [{ provider: 'Staging assistant', raw: '{{prompt}}', metrics: {} }],
      results: { results: [] },
    },
  },
  '/promptfoo/api/model-audit/scans': { scans: [], total: 0 },
  '/promptfoo/api/model-audit/scans/123': savedScan({ id: '123', name: 'Weight scan' }),
  '/promptfoo/api/user/email': { email: null, telemetryEnabled: true },
};
const heading = (name: string) => page.getByRole('heading', { name, exact: true });
const url = () => location.pathname + location.search + location.hash;

function visit(path: string, previous = '/history') {
  history.replaceState(null, '', '/promptfoo' + previous);
  history.pushState(null, '', '/promptfoo' + path);
  // App creates its browser router on import. Notify it of the starting URL before mounting.
  window.dispatchEvent(new PopStateEvent('popstate'));
  render(<App />);
}

beforeEach(() => {
  capture.mockClear();
  requests.length = 0;
  useUserStore.setState({
    email: 'reader@example.com',
    userId: 'reader',
    telemetryEnabled: true,
    isLoading: false,
  });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const request = new URL(input instanceof Request ? input.url : String(input), location.href);
    requests.push(request);
    const response = Response.json(
      responses[request.pathname] ?? { success: true, status: 'DISABLED', data: [] },
    );
    Object.defineProperty(response, 'url', { value: request.href });
    return response;
  });
});

afterEach(() => {
  cleanup();
  history.replaceState(original.state, '', original.href);
  useApiConfig.setState(useApiConfig.getInitialState());
  useUserStore.setState(useUserStore.getInitialState());
  vi.restoreAllMocks();
});

afterAll(() => vi.unstubAllEnvs());

it('loads the decoded path ID ahead of the query ID on a prefixed eval deep link', async () => {
  const path = '/eval/eval-08:00%2F%E2%9C%93%20%25%24%23%40!/?evalId=other&mode=failures#results';
  visit(path);
  await expectPage(path, 'Eval eval-08:00/✓ %$#@! (failures)');
});

it('replaces media filters and restores them with Back and Forward', async () => {
  visit('/media?type=image&evalId=example', '/eval/example');
  await expectPage('/media?type=image&evalId=example', 'Media Library');
  const filters = { type: 'audio', evalId: 'example' };
  const currentFilters = () => Object.fromEntries(new URLSearchParams(location.search));
  const audio = page.getByRole('tab', { name: 'Audio' });
  await expect
    .element(page.getByRole('tab', { name: 'Images' }))
    .toHaveAttribute('aria-selected', 'true');
  await audio.click();
  await expect.poll(currentFilters).toEqual(filters);
  await expect
    .poll(() =>
      Object.fromEntries(
        requests.filter((url) => url.pathname === library).pop()?.searchParams ?? [],
      ),
    )
    .toMatchObject(filters);
  const link = page.getByRole('link', { name: 'History', exact: true });
  await expect.element(link).toHaveAttribute('href', '/promptfoo/history');
  await link.click();
  await expect.element(heading('Evaluation History')).toBeVisible();

  history.back();
  await expect.element(audio).toHaveAttribute('aria-selected', 'true');
  expect(location.pathname).toBe('/promptfoo/media');
  expect(currentFilters()).toEqual(filters);
  history.back();
  await expect.element(heading('Eval example (all)')).toBeVisible();
  history.forward();
  await expect.element(audio).toHaveAttribute('aria-selected', 'true');
});

async function expectPage(path: string, name: string) {
  await expect.element(heading(name)).toBeVisible();
  await expect.element(page.getByRole('main', { includeHidden: true })).toBeInTheDocument();
  expect(url()).toBe('/promptfoo' + path);
  await expect
    .poll(() => capture)
    .toHaveBeenCalledWith('webui_page_view', { path: path.split('?')[0] });
}

it.each([
  ['/eval?evalId=from-query', 'Eval from-query (all)'],
  ['/prompts', 'Prompts'],
  ['/model-audit', 'No Model Scans Yet'],
  ['/model-audit/setup', 'Model Audit Setup'],
  ['/model-audit/123', 'Weight scan'],
  ['/setup', 'Create Evaluation'],
  ['/launcher', 'Page Not Found'],
])('opens the %s bookmark', async (path, name) => {
  visit(path);
  await expectPage(path, name);
});

it('returns a missing page to the list of evaluations', async () => {
  visit('/eval/example/extra');
  await expectPage('/eval/example/extra', 'Page Not Found');
  await page.getByRole('button', { name: 'See Evals' }).click();
  await expectPage('/evals', 'Evaluations');
});

it.each([
  ['/', '/eval', 'Latest eval (all)'],
  ['/dashboard/', '/eval', 'Latest eval (all)'],
  ['/report', '/reports', 'Red Team Reports'],
  ['/progress', '/history', 'Evaluation History'],
  ['/model-audit/history', '/model-audits', 'Scan History'],
  ['/redteam', '/redteam/setup', 'LLM Red Team Configuration Setup'],
])('lets Back leave a redirected %s bookmark', async (path, target, name) => {
  if (path === '/redteam') {
    const previous = useSetupState.getState();
    onTestFinished(() => {
      useSetupState.setState(previous);
    });
    useSetupState.setState({ hasSeenSetup: false });
  }
  visit(path, '/datasets');
  await expectPage(target, name);
  history.back();
  await expectPage('/datasets', 'Datasets');
});

it('opens the enabled launcher outside the shell while stale dashboard links still open the latest eval', async () => {
  // App's router was created on import with the launcher disabled.
  vi.stubEnv('VITE_PROMPTFOO_LAUNCHER', 'true');
  const router = createMemoryRouter(createAppRoutes(), {
    basename: '/tools',
    initialEntries: ['/tools/history', '/tools/dashboard', '/tools/'],
  });
  vi.stubEnv('VITE_PROMPTFOO_LAUNCHER', '');
  renderWithProviders(<RouterProvider router={router} />);
  await expect.element(heading('Welcome to Promptfoo')).toBeVisible();
  await expect.element(page.getByRole('main')).not.toBeInTheDocument();
  expect(router.state.location.pathname).toBe('/tools/launcher');
  await act(() => router.navigate(-1));
  await expect.element(heading('Latest eval (all)')).toBeVisible();
  expect(router.state.location.pathname).toBe('/tools/eval');
  await act(() => router.navigate(-1));
  await expect.element(heading('Evaluation History')).toBeVisible();
  router.dispose();
});

it.each([
  ['/reports?evalId=example', report],
  ['/reports', '/promptfoo/api/results'],
])('asks a signed-out visitor to log in before requesting %s', async (path, blockedRequest) => {
  useUserStore.setState(useUserStore.getInitialState());
  const fetchEmail = vi.spyOn(useUserStore.getState(), 'fetchEmail');
  visit(path);
  await expect.element(heading('View Report')).toBeVisible();
  // Login fetches the visitor again on mount. Let it finish writing the user
  // store before the next visit starts with a signed-in reader.
  await Promise.all(fetchEmail.mock.results.map(({ value }) => value));
  expect(location.pathname).toBe('/promptfoo/login');
  expect(requests.map(({ pathname }) => pathname)).not.toContain(blockedRequest);
  await expect.poll(() => capture).toHaveBeenCalledWith('webui_page_view', { path: '/login' });
});

it('opens the requested report for a signed-in visitor', async () => {
  visit('/login?redirect=%2Freports%3FevalId%3Dexample%26view%3Dtable');
  await expect.element(page.getByText('Target: Staging assistant', { exact: true })).toBeVisible();
  expect(url()).toBe('/promptfoo/reports?evalId=example&view=table');
});

it.each(['https://example.invalid/', '//example.invalid/', '%'])(
  'rejects login redirect %s',
  async (redirect) => {
    visit('/login?redirect=' + encodeURIComponent(redirect));
    await expect.element(heading('Latest eval (all)')).toBeVisible();
    expect(location.href).toBe(new URL('/promptfoo/eval', original.href).href);
  },
);
