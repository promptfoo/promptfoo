import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import ErrorBoundary from './ErrorBoundary';

function Broken(): never {
  throw new Error('invalid result');
}

afterEach(() => vi.unstubAllEnvs());

it('replaces a previously healthy child with the supplied fallback after a render error', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const { rerender } = render(<ErrorBoundary fallback="Unavailable">Results</ErrorBoundary>);
  expect(screen.getByText('Results')).toBeVisible();
  rerender(
    <ErrorBoundary fallback="Unavailable">
      <Broken />
    </ErrorBoundary>,
  );
  expect(screen.getByText('Unavailable')).toBeVisible();
  expect(screen.queryByText('Results')).toBeNull();
});

it('lets developers inspect the original error in the default fallback', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('DEV', true);
  render(
    <ErrorBoundary name="">
      <Broken />
    </ErrorBoundary>,
  );
  const message = screen.getByText(/Something went wrong/);
  expect(message).not.toHaveTextContent('in .');
  await userEvent.click(screen.getByRole('button', { name: 'Show Error Details' }));
  expect(screen.getByText('Error: invalid result')).toBeVisible();
});
