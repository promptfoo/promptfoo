import { TooltipProvider } from '@app/components/ui/tooltip';
import { deferred } from '@app/tests/apiMocks';
import {
  mockIntersectionObserver,
  mockMatchMedia,
  mockWindowLocation,
} from '@app/tests/browserMocks';
import { captureDownloads } from '@app/tests/downloads';
import { useTestTimers } from '@app/tests/timers';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Media from './Media';
import { mediaItem } from './testFixtures';

import type { MediaItem, MediaLibraryResponse } from './types';

vi.mock('@app/hooks/useTelemetry', () => ({ useTelemetry: () => ({ recordEvent: vi.fn() }) }));

beforeEach(() => {
  mockIntersectionObserver();
  mockMatchMedia();
  vi.stubEnv('VITE_PUBLIC_BASENAME', '/preview');
});

afterEach(() => vi.unstubAllEnvs());

const items = [mediaItem('first'), mediaItem('second'), mediaItem('third')];
const success = (data: unknown) => Response.json({ success: true, data });
const list = (rows: MediaItem[], flags: Partial<MediaLibraryResponse> = {}) =>
  success({ items: rows, total: rows.length, hasMore: false, ...flags });
type Endpoint = (query: URLSearchParams) => Response | Promise<Response>;

function serve(library: Endpoint = () => list(items), evals: Endpoint = () => success([])) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (path) => {
    const { pathname, searchParams } = new URL(String(path), location.origin);
    switch (pathname) {
      case '/preview/api/blobs/library':
        return library(searchParams);
      case '/preview/api/blobs/library/evals':
        return evals(searchParams);
      default:
        throw new Error('Unexpected path ' + pathname);
    }
  });
}

async function visit(search = '') {
  const router = createMemoryRouter([{ path: '/media', element: <Media /> }], {
    initialEntries: ['/media' + search],
  });
  const { unmount } = await act(async () =>
    render(
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>,
    ),
  );
  return {
    user: userEvent.setup(),
    params: () => Object.fromEntries(new URLSearchParams(router.state.location.search)),
    back: () => act(() => router.navigate(-1)),
    navigate: (search: string) => act(() => router.navigate(search)),
    unmount,
  };
}

const button = (name: string) => screen.getByRole('button', { name });

it('tracks the viewed card through modal navigation, Back and close', async () => {
  serve();
  const { user, params, back } = await visit('?evalId=eval-1');
  const second = button('Image: second');
  await user.click(second);
  expect(second).toHaveAttribute('aria-label', 'Image: second (currently viewing)');
  expect(params()).toEqual({ hash: 'second', evalId: 'eval-1' });
  expect(screen.getByText('2 / 3')).toBeInTheDocument();

  await user.click(button('Next media item'));
  expect(params().hash).toBe('third');
  expect(screen.getByRole('dialog')).toHaveAccessibleName(/third/);
  expect(screen.queryByRole('button', { name: 'Next media item' })).toBeNull();

  await user.keyboard('+');
  expect(screen.getByRole('dialog')).toHaveTextContent('150%');
  await back();
  expect(screen.getByRole('dialog')).toHaveAccessibleName(/second/);
  expect(screen.getByRole('dialog')).toHaveTextContent('100%');
  await user.click(button('Previous media item'));
  expect(params().hash).toBe('first');
  expect(screen.queryByRole('button', { name: 'Previous media item' })).toBeNull();
  await user.keyboard('{ArrowRight}');
  expect(params().hash).toBe('second');
  await user.keyboard('{Alt>}{ArrowLeft}{/Alt}');
  expect(params().hash).toBe('second');
  await user.keyboard('{ArrowLeft}');
  expect(params().hash).toBe('first');
  await user.keyboard('{Escape}');
  expect(params()).toEqual({ evalId: 'eval-1' });
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('opens the matching loaded card from a bookmark with the saved score and fallback labels', async () => {
  const selected = mediaItem('1234567890', {
    evalId: 'abcdefgh-123',
    evalDescription: undefined,
    promptIdx: 0,
    pass: true,
    score: 0.956,
  });
  const plain = mediaItem('ungraded', { testIdx: 0, score: 0 });
  serve(() => list([plain, items[1], selected]));
  const { user } = await visit('?hash=1234567890');
  const details = within(screen.getByRole('dialog', { name: 'Image preview — 12345678' }));
  expect(details.getByRole('img', { name: 'Generated image' })).toHaveAttribute(
    'src',
    '/preview/api/blobs/1234567890',
  );
  expect(details.getByRole('link', { name: 'View in Eval' })).toHaveAttribute(
    'href',
    '/eval/abcdefgh-123',
  );
  expect(details.getByText('Passed')).toBeVisible();
  expect(details.getByRole('meter')).toHaveAttribute('aria-valuenow', '96');
  await user.keyboard('{Escape}');
  const cards = screen.getAllByRole('listitem');
  expect(within(cards[2]).getByText('Prompt #1')).toBeVisible();
  expect(within(cards[2]).getByText('96%')).toBeVisible();
  expect(within(cards[2]).getByText('Eval abcdefgh')).toBeVisible();
  expect(within(cards[2]).getByText('image/png')).toBeVisible();
  expect(within(cards[0]).getByText('Test #1')).toBeVisible();
  expect(within(cards[0]).queryByText(/%$/)).toBeNull();
});

it('opens the failed image with its original cell and expandable grader reason', async () => {
  const failed = mediaItem('sample', {
    evalDescription: 'Cats',
    provider: 'artist',
    pass: false,
    score: 0,
    prompt: 'Draw a cat',
    testIdx: 0,
    promptIdx: 2,
    graderResults: [
      { name: 'Quality', pass: true, score: 1 },
      { name: 'Safety', pass: false, score: 0, reason: 'Contains a face' },
    ],
  });
  serve(() => list([failed]));
  const { user } = await visit();
  expect(screen.getByText('Cats')).toBeVisible();
  expect(screen.getByText('artist')).toBeVisible();
  expect(screen.getByText('Test #1, Prompt #3')).toBeVisible();
  expect(screen.getByText('0%')).toBeVisible();
  expect(button('Image: Cats, artist, test 1, prompt 3, sample')).toBeEnabled();
  const image = screen.getByRole('img', { name: 'Cats' });
  expect(image).toHaveAttribute('src', '/preview/api/blobs/sample');
  await user.click(image);
  const details = within(screen.getByRole('dialog'));
  expect(details.queryByText('1 / 1')).toBeNull();
  expect(details.getByText('Failed')).toBeVisible();
  expect(details.getByRole('meter')).toHaveAttribute('aria-valuenow', '0');
  expect(details.getByText('artist')).toBeVisible();
  expect(details.getByText('Draw a cat')).toBeVisible();
  expect(details.getByText('Quality')).toBeVisible();
  expect(details.queryByText('Contains a face')).toBeNull();
  await user.click(details.getByRole('button', { name: /Safety/ }));
  expect(details.getByText('Contains a face')).toBeVisible();
  expect(details.queryByText('2 KB')).toBeNull();
  await user.click(button('Show technical details'));
  expect(details.getByText('2 KB')).toBeVisible();
  expect(details.getByText('Row 1, Col 3')).toBeVisible();
});

it('loads an off-page bookmark by hash without offering navigation in the wrong list', async () => {
  const saved = mediaItem('saved', { evalId: 'another-eval', testIdx: 0 });
  const pending = deferred<Response>();
  serve((q) => {
    if (q.get('hash') === 'old') {
      return pending.promise;
    }
    return q.get('hash') === 'saved' ? list([saved]) : list(items);
  });
  const { params, navigate } = await visit('?hash=old');
  expect(screen.getByText('Loading media item...')).toBeVisible();
  await navigate('?hash=saved');
  expect(screen.getByRole('dialog')).toHaveAccessibleName(/saved/);
  await act(async () => pending.resolve(list([mediaItem('old')])));
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.getByRole('link', { name: 'View in saved' })).toHaveAttribute(
    'href',
    '/eval/another-eval?rowId=1',
  );
  expect(params().hash).toBe('saved');
  expect(dialog.queryByRole('button', { name: 'Next media item' })).toBeNull();
  expect(dialog.queryByText(/\d+ \/ \d+/)).toBeNull();
});

it('dismisses a missing bookmark while preserving the evaluation filter', async () => {
  serve((q) => (q.has('hash') ? list([]) : list(items)));
  const { user, params } = await visit('?evalId=eval-1&hash=missing');
  expect(screen.getByText(/Media item not found/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  await user.click(button('Dismiss'));
  expect(screen.queryByText(/Media item not found/)).toBeNull();
  expect(params()).toEqual({ evalId: 'eval-1' });
});

it('treats query delimiters in an untrusted bookmark as part of the hash', async () => {
  const hash = 'a'.repeat(64);
  serve((query) =>
    query.get('hash') === hash + '&evalId=another'
      ? Response.json({ success: false }, { status: 400 })
      : list(items),
  );
  await visit('?hash=' + hash + '%26evalId%3Danother');
  expect(screen.getByText(/Server error while loading media item/)).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each([
  [
    'HTTP error',
    () => new Response(null, { status: 503 }),
    /Server error while loading media item/,
  ],
  [
    'error payload',
    () => Response.json({ success: false, data: { items } }),
    /Server error while loading media item/,
  ],
  ['network failure', () => Promise.reject(new TypeError('offline')), /check your connection/],
])('retries an off-page bookmark after a %s', async (_, failure, message) => {
  let unavailable = true;
  serve((query) => {
    if (query.get('hash') !== 'saved') {
      return list(items);
    }
    return unavailable ? failure() : list([mediaItem('saved')]);
  });
  const { user } = await visit('?hash=saved');
  expect(screen.getByText(message)).toBeInTheDocument();
  unavailable = false;
  await user.click(button('Retry'));
  expect(await screen.findByRole('dialog')).toHaveAccessibleName(/saved/);
});

it('offers storage setup after clearing filters from an empty disabled library', async () => {
  const videos = deferred<Response>();
  const images = deferred<Response>();
  const disabled = () => list([], { blobStorageEnabled: false });
  serve((q) => {
    if (q.get('type') === 'video') {
      return videos.promise;
    }
    if (q.get('type') === 'image') {
      return images.promise;
    }
    return disabled();
  });
  const { user, params } = await visit('?type=video&evalId=run');
  await user.click(screen.getByRole('tab', { name: 'Images' }));
  await act(async () => videos.resolve(disabled()));
  expect(screen.queryByText('No media found')).toBeNull();
  await act(async () => images.resolve(disabled()));
  expect(screen.getByText('No media found')).toBeInTheDocument();
  await user.click(button('Clear Filters'));
  await screen.findByRole('heading', { name: 'Media unavailable' });
  expect(screen.getByText('PROMPTFOO_ENABLE_BLOB_STORAGE')).toBeVisible();
  expect(params()).toEqual({});
  const link = screen.getByRole('link', { name: /Learn more about blob storage/ });
  expect(link).toHaveAttribute('target', '_blank');
  expect(link).toHaveAttribute('rel', 'noopener noreferrer');
});

it('offers provider docs for an empty library without the optional storage flag', async () => {
  serve(() => list([]));
  await visit();
  expect(screen.getByText('No media files yet')).toBeInTheDocument();
  expect(screen.getByText('0 items')).toBeInTheDocument();
  const docs = screen.getByRole('link', { name: /Providers Docs/ });
  expect(docs).toHaveAttribute('href', 'https://www.promptfoo.dev/docs/providers/');
  expect(docs).toHaveAttribute('target', '_blank');
  expect(docs).toHaveAttribute('rel', 'noopener noreferrer');
});

it.each([
  ['Oldest first', 'createdAt'],
  ['Smallest first', 'sizeBytes'],
])('combines type and %s in the request and bookmark', async (order, field) => {
  serve((q) =>
    q.get('type') === 'video' && q.get('sortField') === field && q.get('sortOrder') === 'asc'
      ? list([{ ...mediaItem('match'), kind: 'video' }])
      : list([]),
  );
  const { user, params } = await visit();
  await user.click(screen.getByRole('tab', { name: 'Videos' }));
  await user.click(
    screen.getAllByRole('combobox').find((select) => select.textContent === 'Newest first')!,
  );
  await user.click(screen.getByRole('option', { name: order }));
  await screen.findByRole('button', { name: 'Video: match' });
  expect(params()).toEqual({ type: 'video', sortField: field, sortOrder: 'asc' });
  expect(screen.getByText('1 item')).toBeInTheDocument();
});

it('searches server-side, selects the evaluation by ID and restores all evaluations', async () => {
  serve(
    (q) => (q.get('evalId') === 'id&1' ? list([mediaItem('filtered')]) : list(items)),
    (q) => success(q.get('search') === 'cat' ? [{ description: 'Cats', evalId: 'id&1' }] : []),
  );
  const { user, params } = await visit();
  await user.click(screen.getByText('All Evaluations'));
  await screen.findByText('No evaluations found');
  const search = screen.getByPlaceholderText('Search evaluations...');
  await user.type(search, 'dog');
  await user.click(within(screen.getByRole('dialog')).getByRole('button'));
  expect(search).toHaveValue('');
  await user.type(search, 'cat');
  await user.click(await screen.findByRole('option', { name: 'Cats' }));
  await screen.findByText('filtered');
  expect(params().evalId).toBe('id&1');
  await user.click(screen.getByText('Cats'));
  expect(screen.getByPlaceholderText('Search evaluations...')).toHaveValue('');
  await user.click(screen.getByRole('option', { name: 'All Evaluations' }));
  await screen.findByText('second');
  expect(params().evalId).toBeUndefined();
});

it('keeps the library usable while the evaluation picker loads and fails', async () => {
  const initial = deferred<Response>();
  const search = deferred<Response>();
  serve(undefined, (q) => (q.has('search') ? search.promise : initial.promise));
  const { user } = await visit();
  await user.click(screen.getByText('All Evaluations'));
  expect(screen.getByText('Loading evaluations...')).toBeInTheDocument();
  await user.type(screen.getByPlaceholderText('Search evaluations...'), 'x');
  await act(async () => initial.resolve(success([])));
  expect(screen.getByText('Loading evaluations...')).toBeVisible();
  search.resolve(new Response(null, { status: 500 }));
  await screen.findByText('Failed to load evaluations');
  await user.keyboard('{Escape}');
  expect(button('Image: second')).toBeEnabled();
});

it('retries the library and appends the next page for the active filter at its loaded offset', async () => {
  let down = true;
  const stale = deferred<Response>();
  serve((q) => {
    if (down) {
      return new Response(null, { status: 500 });
    }
    if (q.get('offset') === '2') {
      return q.get('type') === 'image' ? list([items[2]], { total: 3 }) : stale.promise;
    }
    return list(items.slice(0, 2), { total: 3, hasMore: true });
  });
  const { user } = await visit();
  expect(screen.getByText(/Server error \(500\)/)).toBeInTheDocument();
  down = false;
  await user.click(button('Retry'));
  expect(await screen.findByText('3 items')).toBeInTheDocument();
  expect(screen.getByRole('list', { name: 'Media library - showing 2 of 3 items' })).toBeVisible();
  await user.click(button('Load more'));
  expect(screen.getByText('Loading more...')).toBeVisible();
  await user.click(screen.getByRole('tab', { name: 'Images' }));
  await user.click(await screen.findByRole('button', { name: 'Load more' }));
  await screen.findByText('third');
  await act(async () => stale.resolve(list([mediaItem('old')])));
  expect(screen.queryByText('old')).toBeNull();
  expect(screen.getByRole('list', { name: 'Media library - 3 items' })).toBeInTheDocument();
  expect(button('Image: second')).toBeEnabled();
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
});

it('downloads and shares the current item after navigating from a file bookmark', async () => {
  const files = captureDownloads();
  const bookmark = '?hash=report&evalId=eval-1';
  mockWindowLocation('/preview/media' + bookmark);
  const paper: MediaItem = { ...mediaItem('report'), kind: 'other', mimeType: 'application/pdf' };
  serve(() => list([paper, mediaItem('0123456789abcdef')]));
  const { user } = await visit(bookmark);
  expect(within(screen.getByRole('dialog')).getByText('Preview not available')).toBeVisible();
  const base = location.origin + '/preview/api/blobs/';
  const pdf = { url: base + 'report', name: 'report.pdf' };
  const png = { url: base + '0123456789abcdef', name: '0123456789ab.png' };
  await user.keyboard('{Control>}d{/Control}');
  expect(files).toHaveLength(0);
  await user.keyboard('d{ArrowRight}D');
  expect(files).toMatchObject([pdf, png]);
  await user.click(screen.getAllByRole('button', { name: 'Copy permalink' })[0]);
  expect(await navigator.clipboard.readText()).toBe(
    location.origin + '/preview/media?hash=0123456789abcdef',
  );
  await user.keyboard('{Escape}');
  expect(within(screen.getAllByRole('listitem')[0]).getByText('2 KB')).toBeVisible();
  await user.click(button('File: report'));
  const image = within(screen.getAllByRole('listitem')[1]);
  await user.click(image.getByRole('button', { name: 'Download 0123456789abcdef' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(files).toMatchObject([pdf, png, pdf, png]);
});

it('downloads selected files and stops the remaining download when leaving the page', async () => {
  serve();
  const files = captureDownloads();
  const { user, unmount } = await visit();
  await user.click(screen.getAllByRole('button', { name: 'Download' })[0]);
  await user.click(screen.getByRole('menuitem', { name: /Select Items/ }));
  const cards = screen.getAllByRole('listitem');
  expect(within(cards[1]).queryByRole('button', { name: /^Download/ })).toBeNull();
  await user.click(within(cards[1]).getByRole('button', { name: 'Select second' }));
  await user.click(button('Image: third (not selected)'));
  expect(button('Image: third (selected)')).toBeInTheDocument();
  expect(within(cards[1]).getByRole('button', { name: 'Deselect second' })).toBeInTheDocument();

  const timers = useTestTimers();
  act(() => button('Download (2)').click());
  expect(files).toMatchObject([
    { url: location.origin + '/preview/api/blobs/second', name: 'second.png' },
  ]);
  unmount();
  await timers.advanceByAsync(1000);
  expect(files).toHaveLength(1);
});
