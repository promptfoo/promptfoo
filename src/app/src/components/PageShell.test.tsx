import { mockWindowLocation } from '@app/tests/browserMocks';
import { renderWithProviders } from '@app/utils/testutils';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter, Route, Routes } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({
  init: vi.fn(),
  identify: vi.fn(),
  capture: vi.fn(),
  set_config: vi.fn(),
}));
vi.mock('./telemetryClient', () => ({ default: sdk }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function visitMissingPage(disableTelemetry: boolean, telemetryEnabled = true) {
  vi.stubEnv('VITE_POSTHOG_KEY', 'test-key');
  vi.stubEnv('VITE_POSTHOG_HOST', 'https://metrics.example');
  vi.stubEnv('VITE_PROMPTFOO_DISABLE_TELEMETRY', String(disableTelemetry));
  mockWindowLocation('/missing?filter=active#overview');
  const responses: Record<string, unknown> = {
    '/api/user/email': { email: 'owner@example.com', telemetryEnabled },
    '/api/user/id': { id: 'user-123' },
    '/api/version': { updateAvailable: true, currentVersion: '1', latestVersion: '2' },
  };
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (path) => {
    const response = Response.json(responses[String(path)]);
    Object.defineProperty(response, 'url', {
      value: new URL(String(path), window.location.href).href,
    });
    return response;
  });
  const { default: PageShell } = await import('./PageShell');
  const { default: NotFoundPage } = await import('../pages/NotFoundPage');
  const { useUserStore } = await import('@app/stores/userStore');
  renderWithProviders(
    <BrowserRouter>
      <Routes>
        <Route element={<PageShell />}>
          <Route path="/evals" element="All evaluations" />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Routes>
    </BrowserRouter>,
  );
  expect(screen.getByRole('heading', { name: 'Page Not Found' })).toBeVisible();
  await waitFor(() =>
    expect(useUserStore.getState()).toMatchObject({
      email: 'owner@example.com',
      userId: 'user-123',
    }),
  );
  const identityCalls = fetchSpy.mock.calls
    .map(([path]) => path)
    .filter((path) => String(path).startsWith('/api/user/'));
  expect(identityCalls.sort()).toEqual(['/api/user/email', '/api/user/id']);
  return async (enabled: boolean) => {
    responses['/api/user/email'] = { email: 'updated@example.com', telemetryEnabled: enabled };
    await act(async () => {
      useUserStore.setState({ email: null });
      await useUserStore.getState().fetchEmail();
    });
  };
}

it.each(['build', 'server'])(
  'keeps the route and local user identity available with telemetry disabled by the %s',
  async (source) => {
    await visitMissingPage(source === 'build', source !== 'server');
    expect(sdk.init).not.toHaveBeenCalled();
    expect(sdk.capture).not.toHaveBeenCalled();
    expect(sdk.identify).not.toHaveBeenCalled();
  },
);

it('keeps replay disabled when remote settings enable recording for every session', async () => {
  await visitMissingPage(false);
  await waitFor(() => expect(sdk.init).toHaveBeenCalled());
  const { default: client } =
    await vi.importActual<typeof import('./telemetryClient')>('./telemetryClient');
  // Exercise the SDK's remote settings and event pipeline without sending any requests.
  const send = vi.spyOn(client, '_send_request').mockImplementation(() => {});
  client.init('test-key', {
    ...sdk.init.mock.calls[0][1],
    loaded: () => {},
    persistence: 'memory',
    opt_out_capturing_by_default: false,
    request_batching: false,
  });
  client._onRemoteConfig({
    sessionRecording: { sampleRate: '1', endpoint: '/s/' },
    supportedCompression: [],
    siteApps: [],
    isAuthenticated: false,
    toolbarParams: {},
    toolbarVersion: 'toolbar',
  });

  expect(client.sessionRecordingStarted()).toBe(false);
  expect(client.capture('$pageview')).toBeDefined();
  send.mockClear();
  expect(
    client.capture('$snapshot', {
      $snapshot_data: [{ textContent: 'Private evaluation output' }],
    }),
  ).toBeUndefined();
  expect(send).not.toHaveBeenCalled();

  client.opt_out_capturing();
  expect(client.capture('$pageview')).toBeUndefined();
});

it('reports one pageview per visit when the SDK is ready and routes missing pages to the eval list', async () => {
  await visitMissingPage(false);
  await waitFor(() => expect(sdk.init).toHaveBeenCalled());
  expect(screen.getByRole('button', { name: 'View Results' })).toBeVisible();
  expect(await screen.findByText('Update available: v2')).toBeVisible();
  expect(screen.getByRole('heading', { name: '404' })).toBeVisible();
  expect(screen.getByText(/doesn't exist or has been moved/)).toBeVisible();
  expect(sdk.init).toHaveBeenCalledExactlyOnceWith(
    'test-key',
    expect.objectContaining({
      api_host: 'https://metrics.example',
      capture_pageview: false,
      disable_external_dependency_loading: true,
      disable_session_recording: true,
    }),
  );
  expect(sdk.capture).not.toHaveBeenCalled();
  expect(sdk.identify).not.toHaveBeenCalled();
  act(() => sdk.init.mock.calls[0][1].loaded(sdk));
  expect(sdk.identify).toHaveBeenCalledWith('user-123', { email: 'owner@example.com' });
  await userEvent.click(screen.getByRole('button', { name: 'See Evals' }));
  expect(await screen.findByText('All evaluations')).toBeVisible();
  expect(sdk.capture.mock.calls.filter(([event]) => event === '$pageview')).toEqual([
    [
      '$pageview',
      {
        $current_url: window.location.origin + '/missing?filter=active#overview',
        pathname: '/missing',
        search: '?filter=active',
        hash: '#overview',
      },
    ],
    [
      '$pageview',
      { $current_url: window.location.origin + '/evals', pathname: '/evals', search: '', hash: '' },
    ],
  ]);
});

it('pauses telemetry when the server revokes it and resumes without overriding browser consent', async () => {
  const refresh = await visitMissingPage(false);
  await waitFor(() => expect(sdk.init).toHaveBeenCalled());
  const config = sdk.init.mock.calls[0][1];
  expect(config.opt_out_capturing_by_default).toBe(import.meta.env.DEV);
  act(() => config.loaded());
  const event = { event: '$autocapture' };
  expect(config.before_send(event)).toBe(event);

  await refresh(false);
  expect(config.before_send(event)).toBeNull();
  expect(sdk.identify).not.toHaveBeenCalledWith('user-123', { email: 'updated@example.com' });
  sdk.capture.mockClear();
  await userEvent.click(screen.getByRole('button', { name: 'See Evals' }));
  expect(await screen.findByText('All evaluations')).toBeVisible();
  expect(sdk.capture).not.toHaveBeenCalled();

  await refresh(true);
  expect(sdk.init).toHaveBeenCalledTimes(1);
  expect(sdk.set_config).not.toHaveBeenCalled();
  expect(config.before_send(event)).toBe(event);
  expect(sdk.identify).toHaveBeenLastCalledWith('user-123', { email: 'updated@example.com' });
  expect(sdk.capture).toHaveBeenCalledWith(
    '$pageview',
    expect.objectContaining({ pathname: '/evals' }),
  );
});
