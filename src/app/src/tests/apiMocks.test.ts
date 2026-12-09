import { callApi } from '@app/utils/api';
import { expect, it, vi } from 'vitest';
import { getCallApiMock, mockCallApiRoutes, resetCallApiMock } from './apiMocks';

vi.mock('@app/utils/api', () => ({ callApi: vi.fn() }));

async function read(path: string, options?: RequestInit) {
  return (await callApi(path, options)).json();
}

it('sets a strict default before reset without clearing history, and restores it on reset', async () => {
  vi.mocked(callApi).mockReset();
  await callApi('/before-helper');
  const api = getCallApiMock();
  expect(api).toHaveBeenCalledExactlyOnceWith('/before-helper');
  api.mockResolvedValueOnce(Response.json('first'));
  expect(await read('/queued')).toBe('first');
  await expect(callApi('/extra')).rejects.toThrow('Unhandled GET callApi request in test: /extra');

  mockCallApiRoutes([{ path: '/poll', repeat: true, response: 1 }]);
  resetCallApiMock();
  await expect(callApi('/poll')).rejects.toThrow('Unhandled GET callApi request in test: /poll');
});

it('rejects the wrong path or method without consuming the expected route', async () => {
  mockCallApiRoutes([
    { method: 'POST', path: '/first', response: 1 },
    { method: 'POST', path: '/second', response: 2 },
  ]);
  const post = { method: 'POST' };
  await expect(callApi('/second', post)).rejects.toThrow(
    'Unexpected POST callApi request in test: /second. Expected next callApi route to match POST /first.',
  );
  expect(await read('/first', post)).toBe(1);
  await expect(callApi('/second')).rejects.toThrow(
    'Unexpected GET callApi request in test: /second. Expected next callApi route to match POST /second.',
  );
  expect(await read('/second', post)).toBe(2);
  await expect(callApi('/second', post)).rejects.toThrow(
    'Unhandled POST callApi request in test: /second',
  );
});

it('serves fresh responses for a repeated pattern until the next route matches', async () => {
  const path = /\/items\/\d+$/g;
  mockCallApiRoutes([
    { path, repeat: true, response: { running: true } },
    { path: '/cancel', rejectWith: new Error('offline') },
  ]);
  expect(await read('/items/1')).toEqual({ running: true });
  expect(await read('/items/2')).toEqual({ running: true });
  expect(path.lastIndex).toBe(0);
  await expect(callApi('/cancel')).rejects.toThrow('offline');
  await expect(callApi('/items/1')).rejects.toThrow(
    'Unhandled GET callApi request in test: /items/1',
  );
});
