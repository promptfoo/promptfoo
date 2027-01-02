import useApiConfig from '@app/stores/apiConfig';
import { deferred } from '@app/tests/apiMocks';
import { afterEach, expect, it, vi } from 'vitest';
import { callApi, fetchUserEmail, getApiBaseUrl, updateEvalAuthor } from './api';

afterEach(() => {
  vi.unstubAllEnvs();
  useApiConfig.setState(useApiConfig.getInitialState());
});

it('defaults to the build-time mount unless the user configures a different API', () => {
  vi.stubEnv('VITE_PUBLIC_BASENAME', '/ui');
  expect(getApiBaseUrl('')).toBe('/ui');
  expect(getApiBaseUrl('/custom-api')).toBe('/custom-api');
});

it('sends the request options to the configured proxy and returns the response', async () => {
  useApiConfig.setState({ apiBaseUrl: 'https://original.example/proxy/' });
  const response = new Response('created', { status: 201 });
  const fetchApi = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
  const options = { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'name' };

  const result = await callApi('/users', options);

  expect(fetchApi).toHaveBeenCalledExactlyOnceWith(
    'https://original.example/proxy/api/users',
    options,
  );
  expect(result.status).toBe(201);
  expect(await result.text()).toBe('created');
});

it('uses an explicitly captured endpoint after global settings change', async () => {
  const fetchApi = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
  const captured = getApiBaseUrl('https://original.example/proxy/');
  useApiConfig.setState({ apiBaseUrl: 'https://changed.example' });

  await callApi('/user/cloud-config', {}, captured);

  expect(fetchApi.mock.calls[0][0]).toBe('https://original.example/proxy/api/user/cloud-config');
});

it('reads the current author email from the local server', async () => {
  const fetchApi = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json({ email: 'author@example.org' }));
  expect(await fetchUserEmail()).toBe('author@example.org');
  expect(fetchApi).toHaveBeenCalledWith('/api/user/email', { method: 'GET' });
});

it('returns no author email when the request or decoding fails', async () => {
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ email: 'stale@example.org' }, { status: 403 }))
    .mockResolvedValueOnce(new Response('invalid JSON'))
    .mockRejectedValueOnce(new Error('offline'));
  expect(await fetchUserEmail()).toBeNull();
  expect(await fetchUserEmail()).toBeNull();
  expect(await fetchUserEmail()).toBeNull();
});

it('patches the chosen evaluation with its new author email', async () => {
  const fetchApi = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json({ message: 'Author updated successfully' }));
  const result = await updateEvalAuthor('eval-17', 'a+b@example.org');
  expect(fetchApi).toHaveBeenCalledExactlyOnceWith('/api/eval/eval-17/author', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: '{"author":"a+b@example.org"}',
  });
  expect(result.message).toBe('Author updated successfully');
});

it('rejects an author update when the server refuses it or is offline', async () => {
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ error: 'Eval not found' }, { status: 404 }))
    .mockRejectedValueOnce(new Error('offline'));
  await expect(updateEvalAuthor('missing', 'author@example.org')).rejects.toThrow(
    'Failed to update eval author',
  );
  await expect(updateEvalAuthor('eval-17', 'author@example.org')).rejects.toThrow('offline');
});

it('orders author writes per eval and keeps the chosen endpoint across navigation', async () => {
  const first = deferred<Response>();
  const request = vi
    .spyOn(globalThis, 'fetch')
    .mockReturnValueOnce(first.promise)
    .mockImplementation(async () => Response.json({ message: 'Saved' }));

  const older = updateEvalAuthor('a', 'old@example.org');
  const newer = updateEvalAuthor('a', 'new@example.org');
  await updateEvalAuthor('b', '');
  useApiConfig.setState({ apiBaseUrl: '/other' });
  const before = request.mock.calls.map(([url]) => url);
  first.resolve(Response.json({ message: 'Saved' }));
  await Promise.all([older, newer]);

  expect(before).toEqual(['/api/eval/a/author', '/api/eval/b/author']);
  expect(request).toHaveBeenLastCalledWith(
    '/api/eval/a/author',
    expect.objectContaining({ body: JSON.stringify({ author: 'new@example.org' }) }),
  );
});

it('still sends a queued author edit if the earlier request fails', async () => {
  const first = deferred<Response>();
  const request = vi
    .spyOn(globalThis, 'fetch')
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(Response.json({ message: 'Saved' }));
  const older = updateEvalAuthor('a', 'old@example.org');
  const newer = updateEvalAuthor('a', '');
  const before = request.mock.calls.length;
  first.reject(new Error('offline'));
  await expect(older).rejects.toThrow('offline');
  await expect(newer).resolves.toEqual({ message: 'Saved' });
  expect(before).toBe(1);
});
