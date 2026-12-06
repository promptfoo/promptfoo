import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { StoreErrorBoundary } from './StoreErrorBoundary';

afterEach(() => vi.restoreAllMocks());

it('lets a visitor retry after a storefront render error', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const error = new Error('Catalog unavailable');
  let unavailable = true;
  function Catalog() {
    if (unavailable) throw error;
    return <p>Shirt</p>;
  }

  render(
    <StoreErrorBoundary>
      <Catalog />
    </StoreErrorBoundary>,
    { onCaughtError: () => {} },
  );
  expect(screen.getByText(/couldn't load the store/i)).toBeVisible();
  expect(log).toHaveBeenCalledWith(
    expect.any(String),
    error,
    expect.objectContaining({ componentStack: expect.stringContaining('Catalog') }),
  );

  unavailable = false;
  fireEvent.click(screen.getByRole('button', { name: /try again/i }));
  expect(screen.getByText('Shirt')).toBeVisible();
});
