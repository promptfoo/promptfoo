import { expect, it, vi } from 'vitest';
import { callApi } from './api';
import { fetchTraces } from './evalOperations';

vi.mock('./api', () => ({ callApi: vi.fn() }));

it('loads traces for an imported eval ID as a single path segment', async () => {
  const signal = new AbortController().signal;
  vi.mocked(callApi).mockResolvedValueOnce(Response.json({ traces: [] }));
  await expect(fetchTraces('imported/eval?#1', signal)).resolves.toEqual([]);
  expect(callApi).toHaveBeenCalledWith('/traces/evaluation/imported%2Feval%3F%231', { signal });
});
