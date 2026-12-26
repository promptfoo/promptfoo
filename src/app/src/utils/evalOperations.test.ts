import { mockCallApiRoutes } from '@app/tests/apiMocks';
import { expect, it, vi } from 'vitest';
import { fetchTraces } from './evalOperations';

vi.mock('./api', () => ({ callApi: vi.fn() }));

it('loads traces for an imported eval ID as a single path segment', async () => {
  const signal = new AbortController().signal;
  const path = '/traces/evaluation/imported%2Feval%3F%231';
  const callApi = mockCallApiRoutes([{ path, response: { traces: [] } }]);
  await expect(fetchTraces('imported/eval?#1', signal)).resolves.toEqual([]);
  expect(callApi).toHaveBeenCalledWith(path, { signal });
});
