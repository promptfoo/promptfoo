import { restoreTestTimers, useTestTimers } from '@app/tests/timers';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { CopyButton } from './copy-button';

afterEach(() => {
  restoreTestTimers();
  vi.restoreAllMocks();
});

it('copies the latest value and shows feedback for two seconds after the last copy', async () => {
  const timers = useTestTimers({ shouldAdvanceTime: true });
  const user = userEvent.setup({ advanceTimers: timers.advanceBy });
  const { rerender } = render(<CopyButton value="first" />);
  const button = screen.getByRole('button', { name: 'Copy' });
  const advance = (ms: number) =>
    act(() => {
      timers.advanceBy(ms);
    });
  await user.click(button);
  expect(await navigator.clipboard.readText()).toBe('first');
  expect(button).toHaveAccessibleName('Copied');
  advance(1000);
  rerender(<CopyButton value={'next\nline'} />);
  await user.click(button);
  expect(await navigator.clipboard.readText()).toBe('next\nline');
  advance(1000);
  expect(button).toHaveAccessibleName('Copied');
  advance(1000);
  expect(button).toHaveAccessibleName('Copy');
});

it('does not start feedback if the clipboard write succeeds after unmount', async () => {
  const user = userEvent.setup();
  let complete!: () => void;
  const pending = new Promise<void>((resolve) => {
    complete = resolve;
  });
  vi.spyOn(navigator.clipboard, 'writeText').mockReturnValue(pending);
  const timer = vi.spyOn(globalThis, 'setTimeout');
  const { unmount } = render(<CopyButton value="test" />);
  await user.click(screen.getByRole('button', { name: 'Copy' }));
  unmount();

  await act(async () => {
    complete();
    await pending;
  });
  expect(timer.mock.calls.filter(([, delay]) => delay === 2000)).toHaveLength(0);
});

it('allows retrying after clipboard access fails', async () => {
  const user = userEvent.setup();
  const failure = new Error('denied');
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(failure);
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  render(<CopyButton value="retry" />);
  const button = screen.getByRole('button', { name: 'Copy' });
  await user.click(button);
  expect(write).toHaveBeenCalledWith('retry');
  expect(error).toHaveBeenCalledWith('Failed to copy to clipboard:', failure);
  expect(button).toHaveAccessibleName('Copy');
  await user.click(button);
  expect(button).toHaveAccessibleName('Copied');
  expect(await navigator.clipboard.readText()).toBe('retry');
});
