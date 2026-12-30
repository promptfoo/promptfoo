import type { ReactNode } from 'react';

import useApiConfig from '@app/stores/apiConfig';
import { useUserStore } from '@app/stores/userStore';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import useCloudConfig, { type CloudConfigData } from './useCloudConfig';

const enabled = { appUrl: 'https://cloud-a.example', isEnabled: true };
const disabled = { appUrl: 'https://cloud-b.example', isEnabled: false };
const server = 'https://api-a.example/';
const proxy = 'https://api-b.example/proxy/';
const sameUser = 'same@example.com';
const loading = { data: null, isLoading: true, error: null };
const ready = (data: CloudConfigData | null, error: string | null = null) => ({
  data,
  isLoading: false,
  error,
});

const client = new QueryClient();
const requests: Array<{
  signal?: AbortSignal | null;
  resolve: (data: Response) => void;
  reject: (reason: unknown) => void;
}> = [];

function mount(strict = false) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result, rerender, unmount } = renderHook(useCloudConfig, {
    wrapper,
    reactStrictMode: strict,
  });
  return {
    rerender,
    unmount,
    expectState: (state: ReturnType<typeof useCloudConfig>) =>
      waitFor(() => expect(result.current).toEqual(state)),
  };
}

const respond = (index: number, data: CloudConfigData, status = 200) =>
  act(async () => requests[index].resolve(Response.json(data, { status })));
const switchServer = (url: string) => act(() => useApiConfig.getState().setApiBaseUrl(url));
const signIn = () => act(() => useUserStore.getState().setEmail(sameUser));

beforeEach(() => {
  requests.length = 0;
  useApiConfig.setState({ apiBaseUrl: server });
  vi.spyOn(globalThis, 'fetch').mockImplementation(
    (_, options) =>
      new Promise((resolve, reject) => {
        requests.push({ resolve, reject, signal: options?.signal });
      }),
  );
});

afterEach(() => {
  cleanup();
  client.clear();
  useApiConfig.setState(useApiConfig.getInitialState());
  useUserStore.setState(useUserStore.getInitialState());
});

it('shares the lookup across ten consumers and refreshes all of them for a late arrival', async () => {
  const views = Array.from({ length: 10 }, () => mount());
  await views[0].expectState(loading);
  expect(requests).toHaveLength(1);
  await respond(0, enabled);
  for (const view of views) {
    await view.expectState(ready(enabled));
  }
  views[0].rerender();
  expect(requests).toHaveLength(1);

  views.push(mount());
  await views[0].expectState({ ...loading, data: enabled });
  expect(requests).toHaveLength(2);
  await respond(1, disabled);
  for (const view of views) {
    await view.expectState(ready(disabled));
  }
});

it('aborts a refresh and forgets the cached value after its last consumer leaves', async () => {
  const first = mount();
  await respond(0, enabled);
  await first.expectState(ready(enabled));
  const second = mount();
  first.unmount();
  expect(requests[1].signal?.aborted).toBe(false);
  await act(async () => second.unmount());
  expect(requests[1].signal?.aborted).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const next = mount();
  await next.expectState(loading);
  await respond(2, disabled);
  await next.expectState(ready(disabled));
});

it('rejects a usable 403 body, then retries on mount with the error cleared', async () => {
  const view = mount();
  await respond(0, enabled, 403);
  await view.expectState(ready(null, 'Failed to fetch cloud config'));
  expect(requests).toHaveLength(1);
  mount();
  await view.expectState(loading);
  await respond(1, disabled);
  await view.expectState(ready(disabled));
});

it('retains the cached configuration for both consumers on a failed refresh', async () => {
  const first = mount();
  await respond(0, enabled);
  await first.expectState(ready(enabled));
  const second = mount();
  await act(async () => requests[1].reject(new Error('Refetch failed')));
  await first.expectState(ready(enabled, 'Refetch failed'));
  await second.expectState(ready(enabled, 'Refetch failed'));
});

it.each([null, 'failed'])('reports a non-Error rejection %j', async (reason) => {
  const view = mount();
  await act(async () => requests[0].reject(reason));
  await view.expectState(ready(null, 'Unknown error'));
  expect(requests).toHaveLength(1);
});

it('ignores old responses arriving before and after the selected endpoint responds', async () => {
  const view = mount();
  switchServer(proxy);
  switchServer('https://api-c.example');
  expect(requests[0].signal?.aborted).toBe(true);
  expect(requests[1].signal?.aborted).toBe(true);
  await respond(1, enabled);
  await view.expectState(loading);
  await respond(2, disabled);
  await view.expectState(ready(disabled));
  await respond(0, enabled);
  await view.expectState(ready(disabled));
});

it('uses the proxy and clears each cached configuration on an A-to-B-to-A round trip', async () => {
  const view = mount();
  await respond(0, enabled);
  await view.expectState(ready(enabled));
  switchServer(proxy);
  await view.expectState(loading);
  await respond(1, disabled);
  await view.expectState(ready(disabled));
  switchServer(server);
  await view.expectState(loading);
  const refreshed = { ...enabled, appUrl: 'https://cloud-refreshed.example' };
  await respond(2, refreshed);
  await view.expectState(ready(refreshed));
  expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([
    'https://api-a.example/api/user/cloud-config',
    'https://api-b.example/proxy/api/user/cloud-config',
    'https://api-a.example/api/user/cloud-config',
  ]);
});

it('hides the previous configuration when reauthentication keeps the same email', async () => {
  signIn();
  const view = mount();
  await respond(0, enabled);
  await view.expectState(ready(enabled));
  signIn();
  await view.expectState(loading);
  await respond(1, disabled);
  await view.expectState(ready(disabled));
});

async function expectDiscarded(view: ReturnType<typeof mount>) {
  expect(requests).toHaveLength(2);
  expect(requests[0].signal?.aborted).toBe(true);
  await respond(1, disabled);
  await view.expectState(ready(disabled));
  await respond(0, enabled);
  await view.expectState(ready(disabled));
}

it('discards the signed-in response after successful logout', async () => {
  signIn();
  const view = mount();
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({}));
  await act(() => useUserStore.getState().logout());
  await expectDiscarded(view);
});

it('keeps the signed-in response when logout fails', async () => {
  signIn();
  const view = mount();
  vi.mocked(fetch).mockRejectedValueOnce(new Error('Offline'));
  await expect(useUserStore.getState().logout()).rejects.toThrow('Offline');
  expect(requests).toHaveLength(1);
  await respond(0, enabled);
  await view.expectState(ready(enabled));
});

it('discards the StrictMode probe response after the live response', async () => {
  await expectDiscarded(mount(true));
});
