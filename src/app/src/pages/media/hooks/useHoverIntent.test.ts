import { mockBrowserProperty, mockMatchMedia, restoreBrowserMocks } from '@app/tests/browserMocks';
import { useTestTimers } from '@app/tests/timers';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it } from 'vitest';
import { useHoverIntent } from './useHoverIntent';

beforeEach(() => {
  mockMatchMedia({ matches: (q) => q === '(hover: hover)' });
});

it.each([
  ['onMouseEnter', 'onMouseLeave', 300],
  ['onFocus', 'onBlur', 150],
] as const)('waits for sustained %s and cancels abandoned previews', (start, end, delay) => {
  const clock = useTestTimers();
  const { result, unmount } = renderHook(() => useHoverIntent());
  const advance = (ms: number) =>
    act(() => {
      clock.advanceBy(ms);
    });
  act(result.current.hoverProps[start]);
  advance(delay - 1);
  expect(result.current.isIntentional).toBe(false);
  act(result.current.hoverProps.onMouseEnter);
  act(result.current.hoverProps.onFocus);
  act(result.current.hoverProps[end]);
  advance(delay);
  expect(result.current.isIntentional).toBe(false);
  act(result.current.hoverProps[start]);
  advance(delay);
  expect(result.current.isIntentional).toBe(true);
  act(result.current.hoverProps[end]);
  expect(result.current.isIntentional).toBe(false);
  act(result.current.hoverProps.onMouseEnter);
  act(result.current.hoverProps.onFocus);
  unmount();
  expect(clock.getTimerCount()).toBe(0);
});

it.each([
  ['touch only', false, false, false],
  ['reduced motion', true, true, false],
] as const)('respects %s for delayed playback', (_, hover, motion, expected) => {
  const clock = useTestTimers();
  mockMatchMedia({
    matches: (q) =>
      (q === '(hover: hover)' && hover) || (q === '(prefers-reduced-motion: reduce)' && motion),
  });
  const { result } = renderHook(() => useHoverIntent());
  act(result.current.hoverProps.onMouseEnter);
  act(() => {
    clock.advanceBy(300);
  });
  expect(result.current.isIntentional).toBe(expected);
});

it('ignores delayed hover work after browser teardown', () => {
  const timers = useTestTimers();
  const { result } = renderHook(() => useHoverIntent());
  act(result.current.hoverProps.onMouseEnter);
  mockBrowserProperty(globalThis, 'window', undefined);
  try {
    timers.advanceBy(300);
  } finally {
    restoreBrowserMocks();
  }
  expect(result.current.isIntentional).toBe(false);
});

it.each([
  ['onMouseEnter', 'onFocus', 200, 100],
  ['onMouseEnter', 'onFocus', 50, 150],
  ['onFocus', 'onMouseEnter', 50, 100],
] as const)(
  'honors the earliest deadline when %s precedes %s by %i ms',
  (first, second, gap, remaining) => {
    const timers = useTestTimers();
    const { result } = renderHook(() => useHoverIntent());

    act(() => {
      result.current.hoverProps[first]();
      timers.advanceBy(gap);
      result.current.hoverProps[second]();
      timers.advanceBy(remaining - 1);
    });
    expect(result.current.isIntentional).toBe(false);
    act(() => {
      timers.advanceBy(1);
    });
    expect(result.current.isIntentional).toBe(true);
  },
);
