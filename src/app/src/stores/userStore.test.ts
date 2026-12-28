import { afterEach, expect, it, vi } from 'vitest';
import { useUserStore } from './userStore';

const state = useUserStore.getState;
const account = { email: 'someone@example.com', userId: '00123' };
const networkError = ['network error', () => Promise.reject(new Error('offline'))] as const;
const signedOut = { email: null, userId: null, isLoading: false };

afterEach(() => useUserStore.setState(useUserStore.getInitialState(), true));

it('loads and caches the email and user ID independently', async () => {
  const fetchApi = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ id: account.userId }))
    .mockResolvedValueOnce(Response.json({ email: account.email }));

  expect(state()).toMatchObject({ email: null, userId: null, isLoading: true });
  await state().fetchUserId();
  expect(state()).toMatchObject({ email: null, userId: account.userId });
  await state().fetchUserId();
  await state().fetchEmail();
  expect(state()).toMatchObject({ ...account, isLoading: false });
  await state().fetchEmail();

  expect(fetchApi.mock.calls).toEqual([
    ['/api/user/id', { method: 'GET' }],
    ['/api/user/email', { cache: 'no-store' }],
  ]);
  expect(state()).toMatchObject(account);
});

it('finishes loading without requesting an email set by login', async () => {
  const fetchApi = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
  state().setEmail(account.email);
  await state().fetchEmail();
  expect(fetchApi).not.toHaveBeenCalled();
  expect(state()).toMatchObject({ email: account.email, isLoading: false });
});

it.each([
  [
    'HTTP error',
    async () => Response.json({ email: account.email, id: account.userId }, { status: 403 }),
  ],
  ['invalid JSON', async () => new Response('invalid JSON')],
  networkError,
] as const)('finishes loading without identifying the user after %s', async (_failure, respond) => {
  const fetchApi = vi.spyOn(globalThis, 'fetch').mockImplementation(respond);
  await state().fetchEmail();
  await state().fetchUserId();
  expect(fetchApi).toHaveBeenCalledTimes(2);
  expect(state()).toMatchObject(signedOut);
});

it('treats an empty user ID as unavailable', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ id: '' }));
  await state().fetchUserId();
  expect(state().userId).toBeNull();
});

it('clears the local identity synchronously', () => {
  state().setEmail(account.email);
  state().setUserId(account.userId);
  expect(state()).toMatchObject(account);
  state().clearUser();
  expect(state()).toMatchObject(signedOut);
});

it.each([
  ['success', async () => new Response()],
  ['HTTP error', async () => new Response(null, { status: 500 })],
  networkError,
] as const)('keeps the local identity consistent with logout on %s', async (outcome, respond) => {
  const fetchApi = vi.spyOn(globalThis, 'fetch').mockImplementation(respond);
  useUserStore.setState(account);
  const pending = state().logout();
  if (outcome === 'success') {
    await pending;
    expect(state()).toMatchObject(signedOut);
  } else {
    await expect(pending).rejects.toThrow();
    expect(state()).toMatchObject(account);
  }
  expect(fetchApi).toHaveBeenCalledExactlyOnceWith(
    '/api/user/logout',
    expect.objectContaining({ method: 'POST' }),
  );
});

it('discards a pending ID lookup and logout when a new session starts', async () => {
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ id: account.userId }))
    .mockResolvedValueOnce(new Response());
  state().setEmail(account.email);
  const pending = Promise.all([state().fetchUserId(), state().logout()]);
  state().setEmail('other@example.org');
  await pending;
  expect(state()).toMatchObject({ email: 'other@example.org', userId: null });
});
