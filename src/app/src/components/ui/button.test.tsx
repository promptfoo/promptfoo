import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { Button } from './button';

it('forwards the action label to a child link without nesting interactive controls', () => {
  render(
    <Button asChild aria-label="Create eval">
      <a href="/eval-creator">New</a>
    </Button>,
  );
  expect(screen.getByRole('link', { name: 'Create eval' })).toHaveAttribute(
    'href',
    '/eval-creator',
  );
  expect(screen.queryByRole('button')).toBeNull();
});
