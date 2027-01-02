import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { cartKey, checkout, renderStore, shirt, variant } from '../../test/store';

import type { FourthwallBundle } from './types';

const sticker = {
  ...shirt,
  id: 'sticker',
  name: 'Sticker',
  slug: 'sticker',
  variants: [
    { ...variant('sticker-small', 'Small', 0), name: 'S' },
    { ...variant('sticker-medium', 'Medium', 2), name: 'M' },
    {
      ...variant('sticker-large', 'L', 4),
      attributes: { size: { name: 'Large', swatch: '#0000ff' } },
    },
  ],
};
const bundle: FourthwallBundle = {
  type: 'BUNDLE',
  id: 'bundle',
  name: 'Sticker Pack',
  slug: 'sticker-pack',
  description: 'Choose each item',
  state: { type: 'AVAILABLE' },
  access: { type: 'PUBLIC' },
  images: [],
  price: { value: 30, currency: 'USD' },
  offers: [shirt, sticker],
  pricingStrategy: { type: 'FIXED_PRICE' },
};
const independent = { variant: shirt.variants[0], quantity: 1 };
const standalone = { id: 'existing-cart', items: [independent] };
const selection = [shirt.variants[0], sticker.variants[2]];
function group(groupedId: string, quantity: number, variants = selection) {
  return variants.map((variant) => ({
    variant,
    quantity,
    groupedBy: { type: 'BUNDLE' as const, groupedId, bundleId: 'bundle' },
  }));
}
const pack = group(independent.variant.id, 1);
const mixed = { ...standalone, items: [independent, ...pack] };
const independentOrder = { items: [{ variantId: 'shirt-small', quantity: 1 }] };
function bundleOrder(quantity: number, ids = ['shirt-small', 'sticker-large']) {
  return { items: ids.map((variantId) => ({ variantId, quantity, bundleId: 'bundle' })) };
}
const products = [shirt, bundle];
const button = (name: string) => screen.getByRole('button', { name });
const cartButton = (count: number) =>
  screen.findByRole('button', { name: `Shopping cart with ${count} items` });
const stickerOption = () => screen.getByRole('combobox', { name: 'Sticker' });
const selectedPackButton = (name: string) =>
  within(screen.getByText('Large').parentElement!).getByRole('button', { name });
const failure = () => new Response(null, { status: 500 });

async function chooseLarge() {
  const card = await screen.findByRole('button', { name: 'View Sticker Pack' });
  expect(card).toHaveTextContent('$30.00');
  expect(button('View Shirt')).toHaveTextContent('$25.00');
  await userEvent.click(card);
  expect(stickerOption()).toHaveTextContent('Medium');
  await userEvent.click(stickerOption());
  expect(screen.getByRole('option', { name: 'Small' })).toHaveAttribute('aria-disabled', 'true');
  await userEvent.click(screen.getByRole('option', { name: 'Large' }));
  await userEvent.click(button('Add to Cart'));
}

it('changes and removes an individual item without replacing the cart', async () => {
  const { post } = renderStore({
    products,
    cart: standalone,
    replies: [
      failure(),
      { ...standalone, items: [{ ...independent, quantity: 2 }] },
      { ...standalone, items: [] },
    ],
  });
  await userEvent.click(await cartButton(1));
  await userEvent.click(button('Increase quantity'));
  expect(await screen.findByRole('alert')).toHaveTextContent('API error: 500');
  expect(button('Decrease quantity')).toBeDisabled();
  await userEvent.click(button('Increase quantity'));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(button('Decrease quantity')).toBeEnabled();
  await userEvent.click(button('Remove item'));
  const change = [
    '/v1/carts/existing-cart/change',
    { items: [{ variantId: 'shirt-small', quantity: 2 }] },
  ];
  expect(post.mock.calls).toEqual([
    change,
    change,
    ['/v1/carts/existing-cart/remove', { items: [{ variantId: 'shirt-small' }] }],
  ]);
  expect(screen.getByText('Your cart is empty')).toBeVisible();
});

it('creates a cart with the selected bundle and clears it after removing its only group', async () => {
  const { post } = renderStore({
    products,
    replies: [
      { id: 'new-cart', items: pack },
      { ...standalone, id: 'fresh-cart' },
    ],
  });
  await chooseLarge();
  expect(localStorage.getItem(cartKey)).toBe('new-cart');
  expect(button('Checkout')).toBeEnabled();
  await userEvent.click(button('Remove item'));
  expect(screen.getByText('Your cart is empty')).toBeVisible();
  expect(localStorage.getItem(cartKey)).toBeNull();
  await userEvent.click(button('Close cart'));
  expect(await cartButton(0)).toBeVisible();
  await userEvent.click(button('View Shirt'));
  await userEvent.click(button('Add to Cart'));
  expect(post.mock.calls).toEqual([
    ['/v1/carts', bundleOrder(1)],
    ['/v1/carts', independentOrder],
  ]);
  expect(checkout().searchParams.get('cartId')).toBe('fresh-cart');
});

it('adds to a saved cart and removes the chosen bundle while preserving its independent shirt', async () => {
  const { post } = renderStore({
    products,
    cart: standalone,
    replies: [mixed, { ...standalone, id: 'replacement-cart' }],
  });
  await chooseLarge();
  expect(screen.getAllByRole('button', { name: 'Remove item' })).toHaveLength(2);
  expect(screen.getByText('Bundle pricing applied at checkout')).toBeVisible();
  expect(localStorage.getItem(cartKey)).toBe('existing-cart');
  await userEvent.click(selectedPackButton('Remove item'));
  expect(post.mock.calls).toEqual([
    ['/v1/carts/existing-cart/add', bundleOrder(1)],
    ['/v1/carts', independentOrder],
  ]);
  expect(screen.queryByText('Large')).toBeNull();
  expect(button('Remove item')).toBeEnabled();
  expect(localStorage.getItem(cartKey)).toBe('replacement-cart');
  await userEvent.click(button('Close cart'));
  expect(await cartButton(1)).toBeVisible();
});

it('shows individual add errors in the open modal and opens the drawer after retry', async () => {
  renderStore({ products, replies: [failure(), standalone] });
  await userEvent.click(await screen.findByRole('button', { name: 'View Shirt' }));
  await userEvent.click(button('Add to Cart'));
  expect(await screen.findByRole('alert')).toHaveTextContent('API error: 500');
  await userEvent.click(button('Add to Cart'));
  expect(button('Checkout')).toBeEnabled();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('retains the chosen size and the saved cart for a retry after a failed addition', async () => {
  const { post } = renderStore({ products, cart: standalone, replies: [failure(), mixed] });
  await chooseLarge();
  expect(await screen.findByRole('alert')).toHaveTextContent('API error: 500');
  expect(stickerOption()).toHaveTextContent('Large');
  expect(localStorage.getItem(cartKey)).toBe('existing-cart');
  await userEvent.click(button('Add to Cart'));
  expect(button('Checkout')).toBeEnabled();
  expect(post.mock.calls).toEqual(Array(2).fill(['/v1/carts/existing-cart/add', bundleOrder(1)]));
});

const soldOut = { type: 'SOLD_OUT' } as const;

it('blocks a sold-out product even if its variant shows stock', async () => {
  renderStore({ products: [{ ...shirt, state: soldOut }] });
  await userEvent.click(await screen.findByRole('button', { name: 'View Shirt' }));
  expect(button('Out of Stock')).toBeDisabled();
});

it.each([
  ['bundle', { ...bundle, state: soldOut }],
  ['sticker', { ...bundle, offers: [shirt, { ...sticker, state: soldOut }] }],
])('prevents buying the pack when the %s is sold out', async (_name, product) => {
  const { post } = renderStore({ products: [product] });
  await userEvent.click(await screen.findByRole('button', { name: 'View Sticker Pack' }));
  expect(button('Out of Stock')).toBeDisabled();
  expect(post).not.toHaveBeenCalled();
});

it('changes only the selected bundle and displays the final replacement subtotal', async () => {
  const other = group('individual', 3, [
    variant('shirt-small-other', 'Medium'),
    variant('sticker-large-other', 'Medium'),
  ]);
  const cart = { ...mixed, items: [...mixed.items, ...other] };
  const started = { ...standalone, id: 'replacement-cart' };
  const second = { ...started, items: [independent, ...group(independent.variant.id, 2)] };
  const complete = {
    ...second,
    items: [...second.items, ...other],
    subtotal: { value: 175, currency: 'USD' },
  };
  const { post } = renderStore({ cart, replies: [started, second, complete] });
  await userEvent.click(await cartButton(5));
  await userEvent.click(selectedPackButton('Increase quantity'));
  expect(post.mock.calls.map(([path]) => path)).toEqual([
    '/v1/carts',
    '/v1/carts/replacement-cart/add',
    '/v1/carts/replacement-cart/add',
  ]);
  expect(post.mock.calls.map(([, order]) => order)).toEqual(
    expect.arrayContaining([
      independentOrder,
      bundleOrder(2),
      bundleOrder(3, ['shirt-small-other', 'sticker-large-other']),
    ]),
  );
  expect(selectedPackButton('Decrease quantity')).toBeEnabled();
  expect(screen.getByText('$175.00')).toBeVisible();
  expect(localStorage.getItem(cartKey)).toBe('replacement-cart');
  await userEvent.click(button('Close cart'));
  await userEvent.click(await cartButton(6));
  expect(checkout().searchParams.get('cartId')).toBe('replacement-cart');
});

it('keeps the original cart while a later replacement batch is pending and after it fails', async () => {
  let finish!: (value: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const { post } = renderStore({
    cart: mixed,
    replies: [{ ...standalone, id: 'unfinished-cart' }, pending],
  });
  await userEvent.click(await cartButton(2));
  const checkoutButton = button('Checkout');
  await userEvent.click(selectedPackButton('Increase quantity'));
  expect(post.mock.calls.map(([path]) => path)).toEqual([
    '/v1/carts',
    '/v1/carts/unfinished-cart/add',
  ]);
  expect(checkoutButton).toBeDisabled();
  expect(selectedPackButton('Increase quantity')).toBeDisabled();
  expect(localStorage.getItem(cartKey)).toBe('existing-cart');
  finish(failure());
  expect(await screen.findByRole('alert')).toHaveTextContent('API error: 500');
  expect(selectedPackButton('Decrease quantity')).toBeDisabled();
  expect(localStorage.getItem(cartKey)).toBe('existing-cart');
  await userEvent.click(button('Close cart'));
  await userEvent.click(await cartButton(2));
  expect(checkout().searchParams.get('cartId')).toBe('existing-cart');
});

it('keeps a newly opened bundle visible when an earlier add finishes', async () => {
  const { promise, resolve } = Promise.withResolvers<Response>();
  renderStore({ products, replies: [promise] });
  await userEvent.click(await screen.findByRole('button', { name: 'View Shirt' }));
  await userEvent.click(button('Add to Cart'));
  await userEvent.click(button('Close'));
  await userEvent.click(button('View Sticker Pack'));
  resolve(Response.json(standalone));
  expect(await screen.findByRole('button', { name: 'Add to Cart' })).toBeEnabled();
  expect(stickerOption()).toBeVisible();
  await userEvent.click(button('Close'));
  expect(await cartButton(1)).toBeVisible();
});
