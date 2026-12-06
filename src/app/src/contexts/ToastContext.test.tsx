import { useToast } from '@app/hooks/useToast';
import { useTestTimers } from '@app/tests/timers';
import { act, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from './ToastContext';

beforeEach(() => {
  useTestTimers();
});

function setup(reactStrictMode = false) {
  return renderHook(() => useToast(), { wrapper: ToastProvider, reactStrictMode });
}

function expectOpen(open: boolean) {
  expect(screen.getByRole('alert')).toHaveClass(open ? 'opacity-100' : 'opacity-0');
}

async function dismiss() {
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  await act(async () => {
    const click = user.click(screen.getByRole('button', { name: 'Dismiss' }));
    await vi.advanceTimersByTimeAsync(0);
    await click;
  });
}

describe('ToastProvider notification lifetime', () => {
  it('keeps the replacement message for two seconds and visible text during its exit', () => {
    const { result } = setup();
    act(() => result.current.showToast('First', 'success'));
    expectOpen(true);
    act(() => vi.advanceTimersByTime(1900));
    act(() => result.current.showToast('Line one\nLine two', 'error'));
    act(() => vi.advanceTimersByTime(1999));
    expectOpen(true);
    const message = screen.getByText('Line one Line two');
    expect(message.textContent).toBe('Line one\nLine two');
    expect(message).toHaveClass('whitespace-pre-line');
    act(() => vi.advanceTimersByTime(1));
    expectOpen(false);
    expect(screen.getByRole('alert')).toHaveTextContent('Line one Line two');
  });

  it('uses a changed duration from the replacement notification', () => {
    const { result } = setup();
    act(() => result.current.showToast('First', 'info', 2000));
    act(() => vi.advanceTimersByTime(1900));
    act(() => result.current.showToast('Second', 'warning', 3000));
    act(() => vi.advanceTimersByTime(2999));
    expectOpen(true);
    act(() => vi.advanceTimersByTime(1));
    expectOpen(false);
  });

  it.each([0, -1])('keeps duration %s visible until explicitly dismissed', async (duration) => {
    const { result } = setup();
    act(() => result.current.showToast('First'));
    act(() => vi.advanceTimersByTime(1900));
    act(() => result.current.showToast('Persistent', 'warning', duration));
    act(() => vi.advanceTimersByTime(10000));
    expectOpen(true);
    await dismiss();
    expectOpen(false);
    expect(screen.getByText('Persistent')).toBeInTheDocument();
  });

  it('dismisses immediately and does not let an old timer close the next notification', async () => {
    const { result } = setup();
    act(() => result.current.showToast('First'));
    act(() => vi.advanceTimersByTime(1900));
    await dismiss();
    expectOpen(false);
    act(() => result.current.showToast('Next'));
    act(() => vi.advanceTimersByTime(100));
    expectOpen(true);
    act(() => vi.advanceTimersByTime(1900));
    expectOpen(false);
  });

  it('cancels notification timers on unmount', () => {
    const { result, unmount } = setup();
    act(() => result.current.showToast('Unmount me'));
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('restarts identical notifications in StrictMode without changing the context API', () => {
    const { result } = setup(true);
    const context = result.current;
    act(() => result.current.showToast('Again'));
    act(() => vi.advanceTimersByTime(1900));
    act(() => result.current.showToast('Again'));
    act(() => vi.advanceTimersByTime(100));
    expectOpen(true);
    expect(result.current).toBe(context);
    act(() => vi.advanceTimersByTime(1899));
    expectOpen(true);
    act(() => vi.advanceTimersByTime(1));
    expectOpen(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
