import { mockBrowserProperty } from '@app/tests/browserMocks';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import DatasetsPage from './datasets/page';
import HistoryPage from './history/page';
import PromptsPage from './prompts/page';

describe.each([
  ['/datasets', 'datasets', DatasetsPage, /Create a dataset to start/],
  ['/history', 'history data', HistoryPage, /Run an evaluation to see results/],
  ['/prompts', 'prompts', PromptsPage, /Create a prompt to start/],
] as const)('%s catalog loading', (path, resource, Page, guidance) => {
  afterEach(() => vi.restoreAllMocks());

  const error = `Failed to load ${resource}. Please try again.`;
  it.each([
    ['HTTP 500', () => Response.json({ error: 'Internal Server Error' }, { status: 500 }), [error]],
    ['offline', () => Promise.reject(new Error('offline')), [error]],
    ['malformed', () => Response.json({ data: {} }), [error]],
    ['empty', () => Response.json({ data: [] }), ['No data found', guidance]],
  ] as const)('shows the appropriate message when %s', async (_, respond, messages) => {
    const fetchResponse = vi.fn(async () => respond());
    mockBrowserProperty(globalThis, 'fetch', fetchResponse);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const { unmount } = render(
      <MemoryRouter initialEntries={[path]}>
        <Page />
      </MemoryRouter>,
    );

    for (const message of messages) {
      expect(await screen.findByText(message)).toBeVisible();
    }
    unmount();
    expect(fetchResponse).toHaveBeenCalledWith(`/api${path}`, {
      signal: expect.objectContaining({ aborted: true }),
    });
  });
});
