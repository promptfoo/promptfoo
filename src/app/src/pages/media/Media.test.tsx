import { TooltipProvider } from '@app/components/ui/tooltip';
import { mockIntersectionObserver } from '@app/tests/browserMocks';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FetchMediaItemResult } from './hooks/useMediaItems';
import type { MediaItem } from './types';

// Mock callApi and useTelemetry before importing the component
vi.mock('@app/utils/api', () => ({
  callApi: vi.fn(),
  getApiBaseUrl: () => '',
}));

vi.mock('@app/hooks/useTelemetry', () => ({
  useTelemetry: () => ({ recordEvent: vi.fn() }),
}));

// Mock thumbnail cache cleanup
vi.mock('@app/utils/media', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@app/utils/media')>()),
  downloadFile: vi.fn(),
}));
vi.mock('./hooks/useThumbnailCache', () => ({
  clearExpiredThumbnails: () => Promise.resolve(),
}));

import { callApi } from '@app/utils/api';
import { downloadFile } from '@app/utils/media';
import * as mediaItemHooks from './hooks/useMediaItems';
import Media from './Media';

// Helper to capture current location for assertions
let navigateTo: ReturnType<typeof useNavigate>;
function LocationDisplay() {
  const location = useLocation();
  navigateTo = useNavigate();
  return <div data-testid="location">{location.search}</div>;
}

function renderMedia(initialPath = '/media') {
  return render(
    <TooltipProvider>
      <MemoryRouter initialEntries={[initialPath]}>
        <Routes>
          <Route
            path="/media"
            element={
              <>
                <Media />
                <LocationDisplay />
              </>
            }
          />
        </Routes>
      </MemoryRouter>
    </TooltipProvider>,
  );
}

const makeItem = (hash: string, description = `Item ${hash}`): MediaItem => ({
  hash,
  mimeType: 'image/png',
  sizeBytes: 1024,
  kind: 'image',
  createdAt: '2025-01-01T00:00:00Z',
  url: `/api/blobs/${hash}`,
  context: {
    evalId: 'eval-1',
    evalDescription: description,
    provider: 'test-provider',
  },
});

const mockItems = [makeItem('aaa111', 'First item'), makeItem('bbb222', 'Second item')];

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function mockApiResponses(
  items: MediaItem[] = mockItems,
  pendingList?: Promise<void>,
  hasMore = false,
) {
  vi.mocked(callApi).mockImplementation(async (url: string, _opts?: any) => {
    if (url.includes('/blobs/library/evals')) {
      return {
        ok: true,
        json: async () => ({ success: true, data: [] }),
      } as Response;
    }

    if (url.includes('/blobs/library')) {
      // Check for hash param (deep-link fetch)
      const hashMatch = url.match(/hash=([^&]+)/);
      if (hashMatch) {
        const hash = decodeURIComponent(hashMatch[1]);
        const item = items.find((i) => i.hash === hash);
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: {
              items: item ? [item] : [],
              total: item ? 1 : 0,
              hasMore: false,
              blobStorageEnabled: true,
            },
          }),
        } as Response;
      }

      if (pendingList) {
        await pendingList;
      }
      return {
        ok: true,
        json: async () => ({
          success: true,
          data: {
            items,
            total: items.length,
            hasMore,
            blobStorageEnabled: true,
          },
        }),
      } as Response;
    }

    return { ok: true, json: async () => ({}) } as Response;
  });
}

describe('Media page URL state machine', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIntersectionObserver();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders the media grid with items', async () => {
    mockApiResponses();
    renderMedia();

    await waitFor(() => {
      expect(screen.getByText('First item')).toBeInTheDocument();
      expect(screen.getByText('Second item')).toBeInTheDocument();
    });
  });

  it('stacks the page header before the narrow layout has enough room', async () => {
    mockApiResponses();
    renderMedia();

    await waitFor(() => {
      expect(screen.getByText('First item')).toBeInTheDocument();
    });

    expect(
      screen.getByRole('heading', { name: 'Media Library' }).parentElement?.parentElement,
    ).toHaveClass('flex-col', 'min-[390px]:flex-row');
  });

  it('allows selection controls to wrap on narrow layouts', async () => {
    const user = userEvent.setup();
    mockApiResponses();
    renderMedia();

    await waitFor(() => {
      expect(screen.getByText('First item')).toBeInTheDocument();
    });

    await user.click(screen.getAllByRole('button', { name: /^Download$/ })[0]);
    await user.click(screen.getByRole('menuitem', { name: /Select Items/i }));

    expect(screen.getByText('0 of 2 selected').parentElement).toHaveClass('flex-wrap');
  });

  it('removes selected items that disappear when the media list reloads', async () => {
    const user = userEvent.setup();
    mockApiResponses();
    renderMedia();

    await screen.findByText('First item');
    await user.click(screen.getAllByRole('button', { name: /^Download$/ })[0]);
    await user.click(screen.getByRole('menuitem', { name: /Select Items/i }));
    await user.click(screen.getByRole('button', { name: 'Select All' }));

    expect(screen.getByText('2 of 2 selected')).toBeInTheDocument();

    mockApiResponses([mockItems[0]]);
    await user.click(screen.getAllByRole('combobox')[0]);
    await user.click(await screen.findByRole('option', { name: 'Oldest first' }));

    await waitFor(() => {
      expect(screen.getByText('1 of 1 selected')).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: 'Download (1)' })).toBeEnabled();
  });

  it('closes download confirmation when a pending page is appended', async () => {
    const user = userEvent.setup();
    const firstPage = Array.from({ length: 11 }, (_, i) => makeItem(String(i)));
    mockApiResponses(firstPage, undefined, true);
    renderMedia();
    await screen.findByText('Item 0');
    await user.click(screen.getAllByRole('button', { name: /^Download$/ })[0]);
    await user.click(screen.getByRole('menuitem', { name: /Select Items/i }));
    await user.click(screen.getByRole('button', { name: 'Select All' }));
    const nextPage = createDeferred<void>();
    mockApiResponses(mockItems, nextPage.promise);
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    await user.click(screen.getByRole('button', { name: 'Download (11)' }));
    expect(screen.getByRole('alertdialog')).toBeVisible();
    await act(async () => nextPage.resolve());
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(downloadFile).not.toHaveBeenCalled();
  });

  it('blocks downloads of the old list while a sort reloads it', async () => {
    const user = userEvent.setup();
    mockApiResponses();
    renderMedia();
    await screen.findByText('First item');
    await user.click(screen.getAllByRole('button', { name: /^Download$/ })[0]);
    await user.click(screen.getByRole('menuitem', { name: /Select Items/i }));
    await user.click(screen.getByRole('button', { name: 'Select All' }));

    const sortedPage = createDeferred<void>();
    mockApiResponses(mockItems, sortedPage.promise);
    await user.click(screen.getAllByRole('combobox')[0]);
    await user.click(await screen.findByRole('option', { name: 'Oldest first' }));

    expect(screen.queryByText('First item')).not.toBeInTheDocument();
    const download = screen.getByRole('button', { name: 'Download (2)' });
    await user.click(download);
    expect(downloadFile).not.toHaveBeenCalled();
    expect(download).toBeDisabled();
    await act(async () => sortedPage.resolve());
    expect(download).toBeEnabled();
  });

  it('allows the header actions to wrap while a bulk download is running', async () => {
    const user = userEvent.setup();
    mockApiResponses();
    renderMedia();

    await waitFor(() => {
      expect(screen.getByText('First item')).toBeInTheDocument();
    });

    await user.click(screen.getAllByRole('button', { name: /^Download$/ })[0]);
    await user.click(screen.getByRole('menuitem', { name: /Select Items/i }));
    await user.click(screen.getByRole('button', { name: 'Select All' }));
    await user.click(screen.getByRole('button', { name: 'Download (2)' }));

    const cancelDownloadButton = await screen.findByRole('button', { name: 'Cancel download' });
    expect(cancelDownloadButton.parentElement?.parentElement).toHaveClass('flex-wrap');
  });

  it('stops the bulk download loop when the page unmounts mid-download', async () => {
    // The loop awaits a timer between files, so before the unmount abort it kept
    // running after teardown and called setState on an unmounted component —
    // surfacing in CI as "ReferenceError: window is not defined".
    const user = userEvent.setup();
    mockApiResponses();
    const { unmount } = renderMedia();

    await waitFor(() => {
      expect(screen.getByText('First item')).toBeInTheDocument();
    });

    await user.click(screen.getAllByRole('button', { name: /^Download$/ })[0]);
    await user.click(screen.getByRole('menuitem', { name: /Select Items/i }));
    await user.click(screen.getByRole('button', { name: 'Select All' }));
    await user.click(screen.getByRole('button', { name: 'Download (2)' }));

    await screen.findByRole('button', { name: 'Cancel download' });
    const callsBeforeUnmount = vi.mocked(downloadFile).mock.calls.length;

    expect(() => unmount()).not.toThrow();

    // Well past the 200ms inter-file delay: an un-aborted loop would have started
    // the next download by now.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(vi.mocked(downloadFile).mock.calls.length).toBe(callsBeforeUnmount);
  });

  it('clicking a card adds hash to URL', async () => {
    const user = userEvent.setup();
    mockApiResponses();
    renderMedia();

    await waitFor(() => {
      expect(screen.getByText('First item')).toBeInTheDocument();
    });

    // Click the first card's button (aria-label includes eval description)
    const cardButton = screen.getByLabelText(/First item/);
    await user.click(cardButton);

    await waitFor(() => {
      const location = screen.getByTestId('location');
      expect(location.textContent).toContain('hash=aaa111');
    });
  });

  it('deep-link: opening with hash param shows modal', async () => {
    mockApiResponses();
    renderMedia('/media?hash=aaa111');

    // The modal dialog should open with the item
    await waitFor(() => {
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });
  });

  it('deep-link: fetches item by hash when not in loaded list', async () => {
    const deepLinkedItem = makeItem('ccc333', 'Deep linked item');

    vi.mocked(callApi).mockImplementation(async (url: string, _opts?: any) => {
      if (url.includes('/blobs/library/evals')) {
        return {
          ok: true,
          json: async () => ({ success: true, data: [] }),
        } as Response;
      }

      if (url.includes('/blobs/library')) {
        const hashMatch = url.match(/hash=([^&]+)/);
        if (hashMatch) {
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: {
                items: [deepLinkedItem],
                total: 1,
                hasMore: false,
                blobStorageEnabled: true,
              },
            }),
          } as Response;
        }

        // Main list doesn't contain ccc333
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: {
              items: mockItems,
              total: mockItems.length,
              hasMore: false,
              blobStorageEnabled: true,
            },
          }),
        } as Response;
      }

      return { ok: true, json: async () => ({}) } as Response;
    });

    renderMedia('/media?hash=ccc333');

    // The modal dialog should open after the hash is fetched
    await waitFor(() => {
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });
  });

  it('deep-link error: shows error for non-existent hash', async () => {
    vi.mocked(callApi).mockImplementation(async (url: string, _opts?: any) => {
      if (url.includes('/blobs/library/evals')) {
        return {
          ok: true,
          json: async () => ({ success: true, data: [] }),
        } as Response;
      }

      if (url.includes('/blobs/library')) {
        const hashMatch = url.match(/hash=([^&]+)/);
        if (hashMatch) {
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: { items: [], total: 0, hasMore: false },
            }),
          } as Response;
        }

        return {
          ok: true,
          json: async () => ({
            success: true,
            data: {
              items: mockItems,
              total: mockItems.length,
              hasMore: false,
              blobStorageEnabled: true,
            },
          }),
        } as Response;
      }

      return { ok: true, json: async () => ({}) } as Response;
    });

    renderMedia('/media?hash=nonexistent');

    await waitFor(() => {
      expect(screen.getByText(/not found/i)).toBeInTheDocument();
    });

    expect(screen.getByText(/not found/i).parentElement).toHaveClass('flex-col', 'sm:flex-row');
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('deep-link error: clears loading and allows retry after an unexpected rejection', async () => {
    mockApiResponses();
    vi.spyOn(mediaItemHooks, 'fetchMediaItemByHash').mockRejectedValueOnce(
      new Error('Unexpected media lookup failure'),
    );

    renderMedia('/media?hash=missing');

    expect(
      await screen.findByText(
        'Unable to load media item. Please check your connection and try again.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByText('Loading media item...')).not.toBeInTheDocument();
  });

  it('deep-link error: retries a transient failure with the shared lookup handler', async () => {
    const user = userEvent.setup();
    const recoveredItem = makeItem('recovered', 'Recovered item');
    mockApiResponses();
    vi.spyOn(mediaItemHooks, 'fetchMediaItemByHash')
      .mockResolvedValueOnce({ item: null, error: 'server_error' })
      .mockResolvedValueOnce({ item: recoveredItem, error: null });

    renderMedia('/media?hash=recovered');

    expect(
      await screen.findByText('Server error while loading media item. Please try again later.'),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });
    expect(mediaItemHooks.fetchMediaItemByHash).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Loading media item...')).not.toBeInTheDocument();
  });

  it('deep-link error: ignores a retry response after navigation clears the hash during a sort', async () => {
    const user = userEvent.setup();
    const recoveredItem = makeItem('recovered', 'Recovered item');
    const retry = createDeferred<FetchMediaItemResult>();
    const sortedPage = createDeferred<void>();

    mockApiResponses();
    vi.spyOn(mediaItemHooks, 'fetchMediaItemByHash')
      .mockResolvedValueOnce({ item: null, error: 'server_error' })
      .mockReturnValueOnce(retry.promise);

    renderMedia('/media?hash=recovered');

    expect(
      await screen.findByText('Server error while loading media item. Please try again later.'),
    ).toBeInTheDocument();

    mockApiResponses(mockItems, sortedPage.promise);
    await user.click(screen.getAllByRole('combobox')[0]);
    await user.click(await screen.findByRole('option', { name: 'Oldest first' }));
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    act(() => navigateTo('/media'));
    await waitFor(() => {
      expect(screen.getByTestId('location')).not.toHaveTextContent('hash=');
    });

    await act(async () => {
      retry.resolve({ item: recoveredItem, error: null });
    });

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByTestId('location')).not.toHaveTextContent('hash=');
    expect(screen.queryByText('Loading media item...')).not.toBeInTheDocument();
    await act(async () => sortedPage.resolve());
  });

  it('refetches a missing hash after another lookup clears its visible error', async () => {
    const second = createDeferred<FetchMediaItemResult>();
    mockApiResponses();
    vi.spyOn(mediaItemHooks, 'fetchMediaItemByHash')
      .mockResolvedValueOnce({ item: null, error: 'not_found' })
      .mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce({ item: null, error: 'not_found' });

    renderMedia('/media?hash=missing-a');
    await screen.findByText(/not found/i);
    await act(async () => navigateTo('/media?hash=missing-b'));
    await waitFor(() => expect(mediaItemHooks.fetchMediaItemByHash).toHaveBeenCalledTimes(2));
    await act(async () => navigateTo('/media?hash=missing-a'));
    await waitFor(() => expect(mediaItemHooks.fetchMediaItemByHash).toHaveBeenCalledTimes(3));

    await act(async () => second.resolve({ item: null, error: 'not_found' }));
  });

  it('hides the previous hash error while the list delays a new lookup', async () => {
    const user = userEvent.setup();
    mockApiResponses();
    vi.spyOn(mediaItemHooks, 'fetchMediaItemByHash').mockResolvedValueOnce({
      item: null,
      error: 'server_error',
    });

    renderMedia('/media?hash=original');
    await screen.findByRole('button', { name: 'Retry' });

    const sortedPage = createDeferred<void>();
    mockApiResponses(mockItems, sortedPage.promise);
    await user.click(screen.getAllByRole('combobox')[0]);
    await user.click(await screen.findByRole('option', { name: 'Oldest first' }));
    await act(async () => navigateTo('/media?hash=replacement&sortField=createdAt&sortOrder=asc'));

    expect(screen.getByTestId('location')).toHaveTextContent('hash=replacement');
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(mediaItemHooks.fetchMediaItemByHash).toHaveBeenCalledTimes(1);
    await act(async () => sortedPage.resolve());
    expect(await screen.findByText(/Media item not found/)).toBeInTheDocument();
  });

  it('closing modal removes hash from URL', async () => {
    const user = userEvent.setup();
    mockApiResponses();
    renderMedia();

    await waitFor(() => {
      expect(screen.getByText('First item')).toBeInTheDocument();
    });

    // Click to open a card
    const cardButton = screen.getByLabelText(/First item/);
    await user.click(cardButton);

    await waitFor(() => {
      const location = screen.getByTestId('location');
      expect(location.textContent).toContain('hash=aaa111');
    });

    // Close the modal (Escape key)
    await user.keyboard('{Escape}');

    await waitFor(() => {
      const location = screen.getByTestId('location');
      expect(location.textContent).not.toContain('hash=');
    });
  });

  it('type filter change updates URL and clears hash', async () => {
    const user = userEvent.setup();
    mockApiResponses();
    renderMedia();

    await waitFor(() => {
      expect(screen.getByText('First item')).toBeInTheDocument();
    });

    // Click the Videos filter
    const videosFilter = screen.getByRole('tab', { name: /Videos/i });
    await user.click(videosFilter);

    await waitFor(() => {
      const location = screen.getByTestId('location');
      expect(location.textContent).toContain('type=video');
    });
  });

  it('shows error when library API returns non-OK response', async () => {
    vi.mocked(callApi).mockImplementation(async (url: string, _opts?: any) => {
      if (url.includes('/blobs/library/evals')) {
        return { ok: true, json: async () => ({ success: true, data: [] }) } as Response;
      }

      if (url.includes('/blobs/library')) {
        return { ok: false, status: 500, json: async () => ({}) } as Response;
      }

      return { ok: true, json: async () => ({}) } as Response;
    });

    renderMedia();

    await waitFor(() => {
      expect(screen.getByText(/Server error/)).toBeInTheDocument();
    });
  });

  it('shows error when evals API returns non-OK response', async () => {
    vi.mocked(callApi).mockImplementation(async (url: string, _opts?: any) => {
      if (url.includes('/blobs/library/evals')) {
        return { ok: false, status: 500, json: async () => ({}) } as Response;
      }

      if (url.includes('/blobs/library')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: {
              items: mockItems,
              total: mockItems.length,
              hasMore: false,
              blobStorageEnabled: true,
            },
          }),
        } as Response;
      }

      return { ok: true, json: async () => ({}) } as Response;
    });

    renderMedia();

    // The evals error should be visible in the filter popover, not as a page-level error.
    // But the page should still render successfully with the library items.
    await waitFor(() => {
      expect(screen.getByText('First item')).toBeInTheDocument();
    });
  });
});
