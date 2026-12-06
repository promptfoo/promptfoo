import { mockMatchMedia } from '@app/tests/browserMocks';
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useIsPrinting } from './useIsPrinting';

it('starts in print mode when the print query already matches', () => {
  mockMatchMedia({ matches: (query) => query === 'print' });
  expect(renderHook(useIsPrinting).result.current).toBe(true);
});

it('follows the print query through preview and releases its listener on unmount', () => {
  const match = mockMatchMedia();
  const { result, unmount } = renderHook(useIsPrinting);
  expect(match).toHaveBeenCalledExactlyOnceWith('print');
  expect(result.current).toBe(false);
  const media = match.mock.results[0].value;
  const [event, listener] = vi.mocked(media.addEventListener).mock.calls[0];
  expect(event).toBe('change');
  act(() => media.dispatchEvent(Object.assign(new Event('change'), { matches: true })));
  expect(result.current).toBe(true);
  act(() => media.dispatchEvent(Object.assign(new Event('change'), { matches: false })));
  expect(result.current).toBe(false);
  unmount();
  expect(media.removeEventListener).toHaveBeenCalledWith('change', listener);
});
