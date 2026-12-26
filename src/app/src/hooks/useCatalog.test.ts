import { deferred } from '@app/tests/apiMocks';
import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useCatalog } from './useCatalog';

it('ignores a stale response after switching catalogs', async () => {
  const stale = deferred<Response>();
  vi.spyOn(globalThis, 'fetch')
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValueOnce(Response.json({ data: ['new'] }));
  const { result, rerender } = renderHook(
    (history: boolean) => useCatalog(history ? 'history' : 'datasets'),
    { initialProps: false },
  );
  rerender(true);
  await waitFor(() => expect(result.current.data).toEqual(['new']));
  await act(async () => stale.resolve(Response.json({ data: ['old'] })));
  expect(result.current).toEqual({ data: ['new'], isLoading: false, error: null });
});
