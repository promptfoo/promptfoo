import type { ComponentProps } from 'react';

import { ToastProvider } from '@app/contexts/ToastContext';
import useApiConfig from '@app/stores/apiConfig';
import { deferred } from '@app/tests/apiMocks';
import { renderWithProviders } from '@app/utils/testutils';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createBrowserRouter, RouterProvider } from 'react-router';
import { io } from 'socket.io-client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import EvalPage from '../page';
import { useResultsViewSettingsStore, useTableStore } from './store';

// Exercise the grid's own refetch in the display-mode test only.
let renderGrid = false;
vi.mock('./ResultsTable', async (importOriginal) => {
  const { default: Grid } = await importOriginal<typeof import('./ResultsTable')>();
  return {
    default: (props: ComponentProps<typeof Grid>) => (renderGrid ? <Grid {...props} /> : null),
  };
});

type Signal = { evalId: string } | { deletedEvalIds: string[] } | null;
const socket = {
  handlers: new Map<string, (signal: Signal) => Promise<void>>(),
  on(name: string, handler: (signal: Signal) => Promise<void>) {
    this.handlers.set(name, handler);
    return this;
  },
  disconnect: vi.fn(),
};
vi.mock('socket.io-client', () => ({ io: vi.fn(() => socket) }));

let router: ReturnType<typeof createBrowserRouter>;
let recents: string[] | null;
const table = vi.fn<(id: string, url: URL) => Promise<Response>>();
const state = useTableStore.getState;
const filter = { type: 'metadata', field: 'topic', operator: 'equals', value: 'weather' } as const;
const hash = '#details-row-51-prompt-1';

function result(description: string) {
  return Response.json({
    config: { description },
    table: {
      head: {
        vars: [],
        prompts: [{ raw: 'Prompt: ' + description, label: 'Prompt', provider: 'echo' }],
      },
      body: [],
    },
    author: 'author',
    totalCount: 0,
    filteredCount: 0,
  });
}

function deferTable() {
  let finish!: (response: Response) => void;
  table.mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      finish = resolve;
    }),
  );
  return (description: string) => finish(result(description));
}

beforeEach(() => {
  vi.clearAllMocks();
  renderGrid = false;
  socket.handlers.clear();
  recents = ['first'];
  table.mockReset().mockImplementation(async (id) => result('Results for ' + id));
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input), window.location.href);
    const id = /\/api\/eval\/([^/]+)\/table$/.exec(url.pathname)?.[1];
    if (id) {
      return table(id, url);
    }
    if (url.pathname.endsWith('/api/results')) {
      if (!recents) {
        return Response.json({}, { status: 500 });
      }
      return Response.json({
        data: recents.map((evalId) => ({ evalId, label: evalId, passRate: 100, createdAt: 1 })),
      });
    }
    if (url.pathname.endsWith('/api/user/email')) {
      return Response.json({ email: 'reader@example.org' });
    }
    throw new Error('Unexpected fetch: ' + url.href);
  });
});

afterEach(() => {
  cleanup();
  router.dispose();
  useTableStore.setState(useTableStore.getInitialState(), true);
  useResultsViewSettingsStore.setState(useResultsViewSettingsStore.getInitialState(), true);
  useApiConfig.setState(useApiConfig.getInitialState(), true);
  window.history.replaceState(null, '', '/');
});

async function visit(url = '/eval/first') {
  window.history.replaceState(null, '', url);
  router = createBrowserRouter([{ path: '/eval/:evalId?', element: <EvalPage /> }]);
  await act(async () => {
    renderWithProviders(
      <ToastProvider>
        <RouterProvider router={router} />
      </ToastProvider>,
    );
  });
}

const go = (url: string) => act(() => router.navigate(url));
const update = (signal: Signal) => socket.handlers.get('update')!(signal);
const send = (signal: Signal) => act(() => update(signal));
const init = () => act(() => socket.handlers.get('init')!({ evalId: 'first' }));
const url = () => location.pathname + location.search + location.hash;

function expectResults(id: string, description = 'Results for ' + id) {
  expect(screen.getByRole('button', { name: description })).toBeVisible();
  expect(state().evalId).toBe(id);
  expect(state().table?.head.prompts[0].raw).toBe('Prompt: ' + description);
}

function expectEmpty() {
  expect(screen.getByText('Welcome to Promptfoo')).toBeVisible();
  expect(state()).toMatchObject({ evalId: '', config: null, table: null, author: null });
}

it('waits on the local root for socket initialization and follows new evaluations', async () => {
  await visit('/eval');
  expect(screen.getByText('Waiting for eval data')).toBeVisible();
  expect(table).not.toHaveBeenCalled();
  await init();
  expectResults('first');
  recents = ['latest', 'first'];
  await send({ evalId: 'latest' });
  expectResults('latest');
  expect(url()).toBe('/eval');
  await send(null);
  expectEmpty();
});

it('shows the loading notice until the pinned table arrives', async () => {
  const finish = deferTable();
  await visit();
  expect(screen.getByText('Waiting for eval data')).toBeVisible();
  await act(async () => finish('Fetched'));
  expectResults('first', 'Fetched');
});

it('reports a missing eval when its initial load and same-view socket refresh both fail', async () => {
  const first = deferred<Response>();
  table
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(Response.json({}, { status: 404 }));
  await visit();
  let pending!: Promise<void>;
  await act(async () => {
    pending = socket.handlers.get('init')!({ evalId: 'first' });
  });
  expect(state().isStreaming).toBe(true);
  await act(async () => {
    first.resolve(Response.json({}, { status: 404 }));
    await pending;
  });
  expect(table).toHaveBeenCalledTimes(2);
  expect(screen.getByText('404 Eval not found')).toBeVisible();
  expect(screen.queryByText('Waiting for eval data')).not.toBeInTheDocument();
  await send({ evalId: 'first' });
  expectResults('first');
});

it('keeps a newer table when the initial request fails late', async () => {
  const first = deferred<Response>();
  table.mockReturnValueOnce(first.promise);
  await visit();
  await act(async () => {
    await state().fetchEvalData('first', { filterMode: 'failures' });
  });
  await act(async () => first.resolve(Response.json({}, { status: 404 })));
  expectResults('first');
  expect(screen.queryByText('404 Eval not found')).not.toBeInTheDocument();
});

it('ignores an old page failure after navigation', async () => {
  const first = deferred<Response>();
  table.mockReturnValueOnce(first.promise);
  await visit();
  await go('/eval/next');
  await act(async () => first.resolve(Response.json({}, { status: 404 })));
  expectResults('next');
});

it('reports a missing pinned evaluation', async () => {
  table.mockResolvedValueOnce(Response.json({}, { status: 404 }));
  await visit();
  expect(screen.getByText('404 Eval not found')).toBeVisible();
});

it('uses the last requested evaluation when both responses arrive after navigation', async () => {
  const first = deferTable();
  const next = deferTable();
  await visit();
  await go('/eval/next');
  await act(async () => {
    first('Original');
    next('Destination');
  });
  expectResults('next', 'Destination');
});

it('keeps the pinned results and refreshes them in the background even if recents fail', async () => {
  recents = null;
  await visit();
  expectResults('first');
  await act(async () => {
    await state().fetchEvalData('first', {
      pageIndex: 2,
      pageSize: 100,
      searchText: 'needle',
      filterMode: 'failures',
      filters: [{ id: 'f', ...filter, logicOperator: 'and', sortIndex: 0 }],
    });
  });
  table.mockClear();
  const finish = deferTable();
  let pending!: Promise<void>;
  await act(async () => {
    pending = update({ evalId: 'first' });
  });
  expectResults('first');
  expect(table).toHaveBeenCalledTimes(1);
  const [id, request] = table.mock.calls[0];
  expect(id).toBe('first');
  expect(Object.fromEntries(request.searchParams)).toMatchObject({
    offset: '200',
    limit: '100',
    search: 'needle',
    filterMode: 'failures',
  });
  expect(JSON.parse(request.searchParams.get('filter')!)).toMatchObject(filter);
  expect(state()).toMatchObject({ isFetching: false, isStreaming: true });
  await act(async () => {
    finish('Regraded');
    await pending;
  });
  expectResults('first', 'Regraded');
  expect(state().isStreaming).toBe(false);
});

it('ignores updates and deletions for other evaluations without flashing the streaming indicator', async () => {
  await visit();
  const stream = vi.fn();
  const unsubscribe = useTableStore.subscribe((s) => s.isStreaming, stream);
  table.mockClear();
  try {
    recents = ['latest', 'first'];
    await send({ evalId: 'latest' });
    await send({ deletedEvalIds: ['another'] });
    recents = null;
    await send({ evalId: 'other' });
    expectResults('first');
    expect(url()).toBe('/eval/first');
    expect(table).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
  } finally {
    unsubscribe();
  }
});

it.each([
  { path: '/eval/first', destination: '/eval/next' },
  { path: '/eval', destination: '/eval' },
])(
  'recovers the survivor on $path after deleting the displayed eval, including a coalesced update',
  async ({ path, destination }) => {
    await visit(path);
    if (path === '/eval') {
      await init();
    }
    expectResults('first');
    recents = ['next', 'older'];
    await send({ deletedEvalIds: ['first'] });
    expect(url()).toBe(destination);
    expectResults('next');
    if (path !== '/eval') {
      expect(router.state.historyAction).toBe('REPLACE');
    }

    recents = ['older'];
    await act(async () => {
      await Promise.all([update({ deletedEvalIds: ['next'] }), update({ evalId: 'older' })]);
    });
    expectResults('older');
    expect(url()).toBe(path === '/eval' ? '/eval' : '/eval/older');
  },
);

it.each([
  { recentsAfter: [], deletedEvalIds: [] },
  { recentsAfter: null, deletedEvalIds: ['first'] },
])(
  'clears the deleted pin and replaces its URL when recents return $recentsAfter',
  async ({ recentsAfter, deletedEvalIds }) => {
    await visit();
    expectResults('first');
    recents = recentsAfter;
    await send({ deletedEvalIds });
    expectEmpty();
    expect(url()).toBe('/eval');
    expect(router.state.historyAction).toBe('REPLACE');
  },
);

it('loads the survivor when a bulk delete on the root reports no IDs', async () => {
  await visit('/eval');
  await init();
  recents = ['survivor'];
  await send({ deletedEvalIds: [] });
  expectResults('survivor');
});

it('does not restore a deleted eval when its earlier socket reload resolves late', async () => {
  await visit('/eval');
  await init();
  const finish = deferTable();
  let reload!: Promise<void>;
  let deletion!: Promise<void>;
  await act(async () => {
    reload = update({ evalId: 'first' });
  });
  expect(state()).toMatchObject({ isFetching: false, isStreaming: true });
  recents = [];
  await act(async () => {
    deletion = update({ deletedEvalIds: ['first'] });
  });
  await act(async () => {
    finish('Deleted table');
    await Promise.all([reload, deletion]);
  });
  expectEmpty();
});

it('keeps search on initial load and issues just the grid request for a display change', async () => {
  renderGrid = true;
  await visit('/eval/first?search=four');
  expect(table).toHaveBeenCalledOnce();
  expect(table.mock.calls[0][1].searchParams.get('search')).toBe('four');
  table.mockClear();
  await go('/eval/first?search=four&mode=failures');
  await waitFor(() => expect(table).toHaveBeenCalledOnce());
  const query = table.mock.calls[0][1].searchParams;
  expect(query.get('search')).toBe('four');
  expect(query.get('filterMode')).toBe('failures');
  expect(io).toHaveBeenCalledOnce();
  expect(socket.disconnect).not.toHaveBeenCalled();
  table.mockClear();
  await send({ evalId: 'first' });
  expect(table).toHaveBeenCalledOnce();
  expect(table.mock.calls[0][1].searchParams.toString()).toBe(query.toString());
});

it.each(['route', 'endpoint'])(
  'drops a socket decision that waited across a change of %s',
  async (change) => {
    await visit();
    const list = deferred<Response>();
    vi.mocked(globalThis.fetch).mockImplementationOnce(() => list.promise);
    let pending!: Promise<void>;
    await act(async () => {
      pending = update({ deletedEvalIds: ['first'] });
    });
    if (change === 'route') {
      await go('/eval/next');
    } else {
      await act(async () => useApiConfig.getState().setApiBaseUrl('/proxy'));
    }
    table.mockClear();
    await act(async () => {
      list.resolve(
        Response.json({
          data: ['older', 'next', 'first'].map((evalId) => ({
            evalId,
            label: evalId,
            passRate: 1,
            createdAt: new Date(2026, 0, 17).getTime(),
          })),
        }),
      );
      await pending;
    });
    const id = change === 'route' ? 'next' : 'first';
    expect(location.pathname).toBe('/eval/' + id);
    expectResults(id);
    expect(table).not.toHaveBeenCalled();
    // The header reads the selected eval's date from the recent list. A route
    // change keeps this endpoint's list, but a new endpoint must not use it.
    expect(screen.queryAllByText('Jan 17, 2026').length > 0).toBe(change === 'route');
  },
);

it('discards signals queued by a connection after it is replaced', async () => {
  await visit();
  const list = deferred<Response>();
  vi.mocked(globalThis.fetch).mockImplementationOnce(() => list.promise);
  let pending!: Promise<void>;
  let queued!: Promise<void>;
  await act(async () => {
    pending = update({ evalId: 'other' });
    queued = update(null);
  });
  await act(async () => useApiConfig.getState().setApiBaseUrl('/proxy'));
  await act(async () => {
    list.resolve(Response.json({ data: [] }));
    await Promise.all([pending, queued]);
  });
  expectResults('first');
  expect(location.pathname).toBe('/eval/first');
});

it('uses the new filter mode on the same socket and reconnects and refetches after changing servers', async () => {
  await visit();
  await go('/eval/first?mode=failures');
  // Model the query committed by the grid before the socket refresh.
  await act(async () => {
    await state().fetchEvalData('first', { filterMode: 'failures' });
  });
  table.mockClear();
  await send({ evalId: 'first' });
  expect(table.mock.calls[0][1].searchParams.get('filterMode')).toBe('failures');
  expect(io).toHaveBeenCalledOnce();
  expect(socket.disconnect).not.toHaveBeenCalled();

  table.mockResolvedValueOnce(result('Remote'));
  await act(async () => useApiConfig.getState().setApiBaseUrl('/proxy'));
  expectResults('first', 'Remote');
  expect(table.mock.lastCall![1].pathname).toBe('/proxy/api/eval/first/table');
  expect(socket.disconnect).toHaveBeenCalledOnce();
  expect(io).toHaveBeenLastCalledWith('', { path: '/proxy/socket.io' });
});

it('opens another eval without its predecessor’s row hints and preserves the source URL on Back', async () => {
  recents = ['next', 'first'];
  const source = '/eval/first?search=weather&rowId=51' + hash;
  await visit(source);
  await userEvent.click(screen.getByRole('button', { name: 'Results for first' }));
  await userEvent.click(await screen.findByRole('link', { name: 'next' }));
  expect(url()).toBe('/eval/next?search=weather');
  expectResults('next');
  screen.getByRole('button', { name: 'Results for next' }).focus();
  await act(() => router.navigate(-1));
  await waitFor(() => expect(url()).toBe(source));
  expect(await screen.findByRole('button', { name: 'Results for first' })).toHaveFocus();
});

it('opens the evaluation picker with platform shortcuts outside the search field', async () => {
  recents = ['first', 'next'];
  await visit('/eval/first?search=weather');
  const user = userEvent.setup();
  const ctrlK = '{Control>}k{/Control}';
  await user.click(screen.getByDisplayValue('weather'));
  await user.keyboard(ctrlK);
  expect(screen.queryByRole('dialog')).toBeNull();
  await user.tab();
  await user.keyboard(ctrlK);
  expect(screen.getByRole('dialog', { name: 'Select Evaluation' })).toBeVisible();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).toBeNull();
  expectResults('first');
  await user.keyboard('{Meta>}k{/Meta}');
  await user.click(await screen.findByRole('row', { name: /next/ }));
  expectResults('next');
  expect(location.pathname).toBe('/eval/next');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('hydrates filters without rewriting the details link during the initial request, and resets them on navigation', async () => {
  const source = '/eval/first?filter=' + encodeURIComponent(JSON.stringify([filter])) + hash;
  const finish = deferTable();
  await visit(source);
  const sent = JSON.parse(table.mock.calls[0][1].searchParams.get('filter')!);
  expect(sent).toMatchObject(filter);
  expect(url()).toBe(source);
  await act(async () => finish('Filtered'));
  await go('/eval/next');
  expect(state().filters.appliedCount).toBe(0);
  expect(table.mock.lastCall![1].searchParams.has('filter')).toBe(false);
});

it('keeps the initial details link for unapplied filters and drops its hints once a filter is applied', async () => {
  const source = '/eval/first?rowId=51' + hash;
  await visit(source);
  act(() => state().addFilter({ ...filter, value: '' }));
  expect(url()).toBe(source);
  const [draft] = Object.values(state().filters.values);
  act(() => state().updateFilter({ ...draft, value: 'weather' }));
  const params = new URLSearchParams(location.search);
  expect(JSON.parse(params.get('filter')!)).toEqual([expect.objectContaining(filter)]);
  expect(params.has('rowId')).toBe(false);
  expect(location.hash).toBe('');
  expect(router.state.historyAction).toBe('REPLACE');
  act(() => state().resetFilters());
  expect(location.search).toBe('');
});

it.each([
  ['?rowId=51', ''],
  [hash, ''],
  ['#section', '#section'],
])(
  'clears only stale row hints on filter reset with no filter in the URL (%s)',
  async (suffix, expected) => {
    await visit();
    act(() => state().addFilter(filter));
    await go('/eval/first' + suffix);
    expect(state().filters.appliedCount).toBe(1);
    act(() => state().resetFilters());
    expect(url()).toBe('/eval/first' + expected);
  },
);
