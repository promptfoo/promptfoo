import React from 'react';

import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { checkout, renderStore, shirt, variant } from '../../test/store';
import { ProductCard } from './ProductCard';

const frontImage = { url: '/front.jpg', width: 800, height: 800 };
const backImage = { ...frontImage, url: '/back.jpg' };

it('opens the shirt by keyboard and checks out the selected variant in its catalog currency', async () => {
  const user = userEvent.setup();
  const html =
    '<p>Shirt <strong>&amp; &#65; &#x42; &lt;C&gt;</strong></p>' +
    '<script type="text/javascript">evil()</script > and <style>.hidden{}</style >&quot;pants&quot;';
  const product = {
    ...shirt,
    description: html,
    images: [frontImage],
    variants: [50, 19.99, 39.99].map((value, i) => ({
      ...variant(`variant-${i}`, `Option ${i}`),
      unitPrice: { value, currency: 'EUR' },
      stock:
        i === 0
          ? { type: 'LIMITED' as const, quantity: 1, inStock: 0 }
          : { type: 'LIMITED' as const, quantity: 1 },
    })),
  };
  const selected = product.variants[1];
  const { post } = renderStore({
    products: [product],
    replies: [{ id: 'cart-123', items: [{ variant: selected, quantity: 1 }] }],
  });
  const card = await screen.findByRole('button', { name: 'View Shirt' });
  expect(card).toHaveTextContent('Shirt');
  expect(card).toHaveTextContent('€19.99');
  const image = within(card).getByRole('img', { name: 'Shirt' });
  fireEvent.load(image);
  await user.hover(card);
  expect(image).toHaveAttribute('src', '/front.jpg');
  expect(image).toBeVisible();
  card.focus();
  await user.keyboard('{Enter}');
  expect(screen.getByText('Shirt & A B <C> and "pants"')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Add to Cart' })).toBeEnabled();
  expect(within(screen.getByRole('dialog')).getByText('€19.99')).toBeVisible();
  await user.click(screen.getByRole('combobox', { name: 'Size' }));
  await user.click(screen.getByRole('option', { name: 'Option 0' }));
  expect(screen.getByRole('button', { name: 'Out of Stock' })).toBeDisabled();
  expect(post).not.toHaveBeenCalled();
  expect(within(screen.getByRole('dialog')).getByText('€50.00')).toBeVisible();
  await user.click(screen.getByRole('combobox', { name: 'Size' }));
  await user.click(screen.getByRole('option', { name: 'Option 1' }));
  expect(within(screen.getByRole('dialog')).getByText('€19.99')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Add to Cart' }));
  expect(post).toHaveBeenCalledExactlyOnceWith('/v1/carts', {
    items: [{ variantId: 'variant-1', quantity: 1 }],
  });

  const url = checkout();
  expect(url.origin + url.pathname).toBe('https://promptfoo-shop.fourthwall.com/checkout/');
  expect(url.searchParams.get('cartId')).toBe('cart-123');
  expect(url.searchParams.get('cartCurrency')).toBe('EUR');
});

it('keeps the front image visible until the alternate image loads and restores it on mouse leave', () => {
  render(<ProductCard product={{ ...shirt, images: [frontImage, backImage] }} onClick={vi.fn()} />);
  const button = screen.getByRole('button');
  const front = screen.getByRole('img', { name: 'Shirt' });
  const back = screen.getByRole('img', { name: 'Shirt alternate view' });
  expect(front).toHaveAttribute('src', '/front.jpg');
  expect(back).toHaveAttribute('src', '/back.jpg');
  expect(front).not.toBeVisible();
  fireEvent.load(front);
  expect(front).toBeVisible();
  fireEvent.mouseEnter(button);
  expect(front).toBeVisible();
  expect(back).not.toBeVisible();
  fireEvent.load(back);
  expect(front).not.toBeVisible();
  expect(back).toBeVisible();
  fireEvent.mouseLeave(button);
  expect(front).toBeVisible();
  expect(back).not.toBeVisible();
});

it('labels the unavailable card and marks both product images as sold out', () => {
  render(
    <ProductCard
      product={{ ...shirt, state: { type: 'SOLD_OUT' }, images: [frontImage, backImage] }}
      onClick={vi.fn()}
    />,
  );
  const card = screen.getByRole('button', { name: 'View Shirt (Sold Out)' });
  expect(within(card).getByText('Sold Out')).toBeInTheDocument();
  const images = within(card).getAllByRole('img');
  expect(images).toHaveLength(2);
  for (const image of images) {
    expect(image).toHaveStyle({ filter: 'grayscale(1)' });
  }
});

it.each([
  ['AVAILABLE', 1, '$20.00'],
  ['AVAILABLE', 0, '$10.00'],
  ['SOLD_OUT', 1, '$10.00'],
] as const)('prices %s products with %i units at the higher price', (state, inStock, price) => {
  const product = {
    ...shirt,
    state: { type: state },
    variants: [
      { ...variant('small', 'Small', 0), unitPrice: { value: 10, currency: 'USD' } },
      { ...variant('large', 'Large', inStock), unitPrice: { value: 20, currency: 'USD' } },
    ],
  };
  render(<ProductCard product={product} onClick={vi.fn()} />);
  expect(screen.getByRole('button')).toHaveTextContent(price);
});
