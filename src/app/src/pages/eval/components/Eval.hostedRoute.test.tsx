import { ToastProvider } from '@app/contexts/ToastContext';
import { deferred } from '@app/tests/apiMocks';
import { renderWithProviders } from '@app/utils/testutils';
import { act, cleanup, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import Eval from './Eval';
import { useResultsViewSettingsStore, useTableStore } from './store';

vi.mock('@app/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@app/constants')>()),
  IS_RUNNING_LOCALLY: false,
}));
vi.mock('./ResultsView', () => ({ default: () => <div>Results loaded</div> }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useTableStore.setState(useTableStore.getInitialState(), true);
  useResultsViewSettingsStore.setState(useResultsViewSettingsStore.getInitialState(), true);
});

function view(fetchId: string | null) {
  return (
    <MemoryRouter>
      <ToastProvider>
        <Eval fetchId={fetchId} />
      </ToastProvider>
    </MemoryRouter>
  );
}

it.each(['a list', 'no evals', 'an error'])(
  'ignores %s from the hosted root route after opening a pinned eval',
  async (outcome) => {
    const root = deferred<Response>();
    const pinned = { head: { prompts: [], vars: [] }, body: [] };
    const requests: string[] = [];
    let lists = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input), location.href);
      if (url.pathname.endsWith('/api/results')) {
        return ++lists === 1 ? root.promise : Response.json({ data: [] });
      }
      if (url.pathname.endsWith('/table')) {
        requests.push(url.pathname);
        return Response.json({ table: pinned, config: {}, totalCount: 0, filteredCount: 0 });
      }
      throw new Error('Unexpected path: ' + url.pathname);
    });
    const page = renderWithProviders(view(null));
    expect(lists).toBe(1);
    await act(async () => page.rerender(view('pinned-eval')));
    expect(screen.getByText('Results loaded')).toBeVisible();
    const table = useTableStore.getState().table;
    expect(table).toEqual(pinned);
    await act(async () => {
      root.resolve(
        outcome === 'an error'
          ? Response.json({}, { status: 500 })
          : Response.json({ data: outcome === 'a list' ? [{ evalId: 'latest-eval' }] : [] }),
      );
    });
    expect(requests).toEqual(['/api/eval/pinned-eval/table']);
    expect(useTableStore.getState().table).toBe(table);
    expect(useTableStore.getState().evalId).toBe('pinned-eval');
    expect(screen.getByText('Results loaded')).toBeVisible();
  },
);
