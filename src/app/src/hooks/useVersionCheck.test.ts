import { useTestTimers } from '@app/tests/timers';
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useVersionCheck } from './useVersionCheck';

const retryDelay = 5 * 60 * 1000;
const storageKey = 'promptfoo:update:dismissedVersion';
const versionInfo = {
  currentVersion: '1.0.0',
  latestVersion: '1.1.0',
  updateAvailable: true,
  selfHosted: true,
  isNpx: false,
  updateCommands: { primary: 'npm i -g promptfoo@latest', alternative: 'npx promptfoo@latest' },
};

it('loads version information once, even after rerender and ten minutes', async () => {
  const timers = useTestTimers();
  const fetchApi = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(versionInfo));
  const { result, rerender } = renderHook(useVersionCheck);
  expect(result.current).toMatchObject({
    versionInfo: null,
    loading: true,
    error: null,
    dismissed: false,
  });
  await act(async () => {});
  expect(result.current).toMatchObject({ versionInfo, loading: false, error: null });
  rerender();
  await act(() => timers.advanceByAsync(2 * retryDelay));
  expect(fetchApi).toHaveBeenCalledOnce();
  expect(fetchApi.mock.calls[0][0]).toBe('/api/version');
});

it('offers the new version after a previous dismissal, and remembers dismissing it across mounts', async () => {
  localStorage.setItem(storageKey, '1.0.0');
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(versionInfo));
  const { result, unmount } = renderHook(useVersionCheck);
  await act(async () => {});
  expect(result.current.dismissed).toBe(false);
  act(() => result.current.dismiss());
  expect(result.current.dismissed).toBe(true);
  expect(localStorage.getItem(storageKey)).toBe('1.1.0');
  unmount();

  const next = renderHook(useVersionCheck);
  await act(async () => {});
  expect(next.result.current.dismissed).toBe(true);
});

it.each(['getItem', 'setItem'] as const)(
  'loads and dismisses the update in memory when storage %s fails',
  async (method) => {
    const fail = () => {
      throw new Error('Storage unavailable');
    };
    vi.spyOn(Storage.prototype, method).mockImplementation(fail);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(versionInfo));

    const { result } = renderHook(useVersionCheck);
    await act(async () => {});
    expect(result.current).toMatchObject({
      versionInfo,
      loading: false,
      error: null,
      dismissed: false,
    });
    act(() => result.current.dismiss());
    expect(result.current.dismissed).toBe(true);
  },
);

it('retries failures every five minutes, then clears the error and stops after recovering', async () => {
  const timers = useTestTimers();
  const advance = (ms: number) => act(() => timers.advanceByAsync(ms));
  const fetchApi = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(Response.json({}, { status: 503 }))
    .mockResolvedValueOnce(Response.json(versionInfo));

  const { result } = renderHook(useVersionCheck);
  await act(async () => {});
  expect(result.current.loading).toBe(false);
  expect(result.current.error).toEqual(new Error('offline'));
  await advance(retryDelay - 1);
  expect(fetchApi).toHaveBeenCalledOnce();
  act(() => timers.advanceBy(1));
  expect(fetchApi).toHaveBeenCalledTimes(2);
  expect(result.current).toMatchObject({ loading: false, error: new Error('offline') });
  await act(async () => {});
  expect(result.current.error).toEqual(new Error('Failed to fetch version information'));
  await advance(retryDelay);
  expect(result.current).toMatchObject({ versionInfo, error: null });
  await advance(retryDelay);
  expect(fetchApi).toHaveBeenCalledTimes(3);
});

it('clears an already scheduled retry on unmount', async () => {
  const timers = useTestTimers();
  const fetchApi = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
  const { unmount } = renderHook(useVersionCheck);
  await act(async () => {});
  expect(timers.getTimerCount()).toBe(1);
  unmount();
  expect(timers.getTimerCount()).toBe(0);
  await act(() => timers.advanceByAsync(retryDelay));
  expect(fetchApi).toHaveBeenCalledOnce();
});

function pendingRequest() {
  let reject!: (error: Error) => void;
  const request = new Promise<Response>((_, fail) => {
    reject = fail;
  });
  const fetchApi = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(request);
  return { fetchApi, fail: () => act(async () => reject(new Error('stale'))) };
}

it('ignores a stale StrictMode failure after the live request succeeds', async () => {
  const timers = useTestTimers();
  const { fetchApi, fail } = pendingRequest();
  fetchApi.mockResolvedValueOnce(Response.json(versionInfo));
  const { result } = renderHook(useVersionCheck, { reactStrictMode: true });
  await act(async () => {});
  expect(result.current.versionInfo).toEqual(versionInfo);
  await fail();
  expect(result.current).toMatchObject({ versionInfo, error: null });
  expect(timers.getTimerCount()).toBe(0);
});

it('never schedules a retry when an in-flight request fails after unmount', async () => {
  const timers = useTestTimers();
  const { fetchApi, fail } = pendingRequest();
  const { unmount } = renderHook(useVersionCheck);
  unmount();
  await fail();
  expect(timers.getTimerCount()).toBe(0);
  expect(fetchApi).toHaveBeenCalledOnce();
});
