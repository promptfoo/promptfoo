import { mockBrowserProperty } from '@app/tests/browserMocks';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import DatasetsPage from './datasets/page';
import HistoryPage from './history/page';
import PromptsPage from './prompts/page';

describe.each([
  ['/datasets', 'datasets', DatasetsPage],
  ['/history', 'history data', HistoryPage],
  ['/prompts', 'prompts', PromptsPage],
] as const)('%s catalog loading', (path, resource, Page) => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    [500, { error: 'Internal Server Error' }, `Failed to load ${resource}. Please try again.`],
    [200, { data: [] }, 'No data found'],
    [200, { data: {} }, `Failed to load ${resource}. Please try again.`],
  ] as const)('shows the appropriate message for HTTP %i', async (status, body, message) => {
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
