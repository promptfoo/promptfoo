import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { renderStore, shirt, variant } from '../../test/store';

it.each([
  ['sold out', { ...shirt, state: { type: 'SOLD_OUT' as const } }],
  ['empty', { ...shirt, variants: [] }],
  ['depleted', { ...shirt, variants: [variant('small', 'Small', 0)] }],
] as const)('blocks cart additions for a product that is %s', async (_label, product) => {
  const user = userEvent.setup();
  const { post } = renderStore({ products: [product] });
  await user.click(await screen.findByRole('button', { name: 'View Shirt (Sold Out)' }));
  const button = within(screen.getByRole('dialog')).getByRole('button', { name: 'Sold Out' });
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(post).not.toHaveBeenCalled();
});

it('adds the first purchasable variant rather than the unavailable first option', async () => {
  const user = userEvent.setup();
  const available = variant('large', 'Large', 2);
  const product = { ...shirt, variants: [variant('small', 'Small', 0), available] };
  const { post } = renderStore({
    products: [product],
    replies: [{ id: 'cart', items: [{ variant: available, quantity: 1 }] }],
  });
  await user.click(await screen.findByRole('button', { name: 'View Shirt' }));
  const button = within(screen.getByRole('dialog')).getByRole('button', { name: 'Add to Cart' });
  expect(button).toBeEnabled();
  await user.click(button);
  expect(post).toHaveBeenCalledExactlyOnceWith('/v1/carts', {
    items: [{ variantId: available.id, quantity: 1 }],
  });
});
