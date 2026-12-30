import { deferred } from '@app/tests/apiMocks';
import { mockBrowserProperty } from '@app/tests/browserMocks';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import DatasetsPage from './datasets/page';
import HistoryPage from './history/page';
import PromptsPage from './prompts/page';

afterEach(() => vi.restoreAllMocks());

describe.each([
  ['/datasets', 'datasets', DatasetsPage],
  ['/history', 'history data', HistoryPage],
  ['/prompts', 'prompts', PromptsPage],
] as const)('%s catalog loading', (path, resource, Page) => {
  it.each([
    [500, { error: 'Internal Server Error' }, `Failed to load ${resource}. Please try again.`],
    [200, { data: [] }, 'No data found'],
    [200, { data: {} }, `Failed to load ${resource}. Please try again.`],
  ] as const)('handles HTTP %i with %j', async (status, body, message) => {
    const fetchResponse = vi.fn(async () => Response.json(body, { status }));
    mockBrowserProperty(globalThis, 'fetch', fetchResponse);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    render(
      <MemoryRouter initialEntries={[path]}>
        <Page />
      </MemoryRouter>,
    );

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(fetchResponse).toHaveBeenCalledWith(`/api${path}`, { signal: expect.any(AbortSignal) });
  });
});

it('ignores a stale catalog response after Strict Mode restarts the request', async () => {
  const stale = deferred<Response>();
  const fetchResponse = vi
    .spyOn(globalThis, 'fetch')
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValueOnce(Response.json({ data: [] }));
  render(<HistoryPage />, { wrapper: MemoryRouter, reactStrictMode: true });
  expect(await screen.findByText('No data found')).toBeInTheDocument();
  expect(fetchResponse.mock.calls[0][1]?.signal?.aborted).toBe(true);
  await act(async () => stale.resolve(Response.json({ data: [{ evalId: 'stale' }] })));
  expect(screen.getByText('No data found')).toBeInTheDocument();
});
