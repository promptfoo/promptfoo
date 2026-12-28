import { ToastProvider } from '@app/contexts/ToastContext';
import { render, screen } from '@testing-library/react';
import Convert from 'ansi-to-html';
import { expect, it, vi } from 'vitest';
import { LogViewer } from './LogViewer';

it('wraps long log lines without forcing horizontal overflow', () => {
  const line = 'unbroken'.repeat(100);
  render(
    <ToastProvider>
      <LogViewer logs={[line]} />
    </ToastProvider>,
  );

  const content = screen.getByText(line);
  expect(content.parentElement).toHaveClass('overflow-y-auto', 'overflow-x-hidden');
  expect(content).toHaveClass('whitespace-pre-wrap', 'break-words');
  expect(content).not.toHaveClass('min-w-max');
});

it.each([false, true])('escapes log HTML even if ANSI conversion fails (%s)', (fail) => {
  if (fail) {
    vi.spyOn(Convert.prototype, 'toHtml').mockImplementation(() => {
      throw new Error('Unable to format log');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  }
  const payload = '<img src="/missing" onerror="alert(1)">';
  render(
    <ToastProvider>
      <LogViewer logs={[payload]} />
    </ToastProvider>,
  );
  expect(screen.getByText(payload)).toBeVisible();
  expect(screen.queryByRole('img')).not.toBeInTheDocument();
});
