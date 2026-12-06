import { ToastProvider } from '@app/contexts/ToastContext';
import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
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
