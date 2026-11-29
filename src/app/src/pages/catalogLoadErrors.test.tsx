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
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shows a load error for an unsuccessful HTTP response', async () => {
    const fetchResponse = vi
      .fn()
      .mockResolvedValue(Response.json({ error: 'Internal Server Error' }, { status: 500 }));
    vi.stubGlobal('fetch', fetchResponse);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    render(
      <MemoryRouter initialEntries={[path]}>
        <Page />
      </MemoryRouter>,
    );

    expect(
      await screen.findByText(`Failed to load ${resource}. Please try again.`),
    ).toBeInTheDocument();
    expect(fetchResponse).toHaveBeenCalledWith(`/api${path}`, {});
  });

  it('shows the empty state after a successful response with no records', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: [] })));

    render(
      <MemoryRouter initialEntries={[path]}>
        <Page />
      </MemoryRouter>,
    );

    expect(await screen.findByText('No data found')).toBeInTheDocument();
  });
});
