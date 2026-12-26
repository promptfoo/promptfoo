import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { cartKey, mockStore, shirt, variant } from '../../test/store';
import {
  formatPrice,
  getAttributeSwatch,
  getCheckoutUrl,
  isInStock,
  isProductSoldOut,
  stripHtml,
  useCart,
} from './useFourthwall';

import type { FourthwallStock } from './types';

it.each(['getItem', 'setItem', 'removeItem'] as const)(
  'creates a usable cart when storage rejects %s',
  async (method) => {
    if (method === 'removeItem') localStorage.setItem(cartKey, 'expired');
    const storage = vi.spyOn(Storage.prototype, method).mockImplementation(() => {
      throw new Error('Storage unavailable');
    });
    const cart = { id: 'new-cart', items: [{ variant: variant('shirt', 'Small'), quantity: 2 }] };
    const post = mockStore({ replies: [cart] });
    const { result } = renderHook(useCart);
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.cart).toBeNull();
    await act(async () => {
      expect(await result.current.addToCart('shirt', 2)).toEqual(cart);
    });

    expect(storage).toHaveBeenCalledWith(cartKey, ...(method === 'setItem' ? ['new-cart'] : []));
    expect(result.current).toMatchObject({ cart, itemCount: 2, isLoading: false, error: null });
    expect(post).toHaveBeenCalledExactlyOnceWith('/v1/carts', {
      items: [{ variantId: 'shirt', quantity: 2 }],
    });
  },
);

it('displays free items at zero dollars', () => {
  expect(formatPrice({ value: 0, currency: 'USD' })).toBe('$0.00');
});

it('displays no description when the catalog omits it', () => {
  expect(stripHtml(null as unknown as string)).toBe('');
});

it('accepts unlimited stock and positive whole units', () => {
  expect(isInStock({ type: 'UNLIMITED' })).toBe(true);
  expect(isInStock({ type: 'LIMITED', inStock: 5 })).toBe(true);
  expect(isInStock({ type: 'LIMITED', quantity: 1 })).toBe(true);
  expect(isInStock({ type: 'LIMITED', inStock: 0, quantity: 1 })).toBe(false);
  expect(isInStock(undefined)).toBe(false);
});

it.each([
  { type: 'UNKNOWN', quantity: 1 },
  { type: 'BACKORDERED', inStock: 2 },
  { type: 'LIMITED' },
  { type: 'LIMITED', quantity: 0 },
  ...['2', Infinity, NaN, -1, 0, 0.5, Number.MAX_SAFE_INTEGER + 1].map((inStock) => ({
    type: 'LIMITED',
    inStock,
  })),
])('rejects invalid or unavailable stock: %j', (stock) => {
  expect(isInStock(stock as FourthwallStock)).toBe(false);
});

it('honors product availability before checking individual variants', () => {
  const empty = { ...shirt, variants: [variant('small', 'Small', 0)] };
  expect(isProductSoldOut({ ...shirt, state: { type: 'SOLD_OUT' } })).toBe(true);
  expect(isProductSoldOut(empty)).toBe(true);
  expect(
    isProductSoldOut({ ...shirt, variants: [...empty.variants, variant('medium', 'Medium', 1)] }),
  ).toBe(false);
});

it('uses a color swatch only when one is supplied', () => {
  expect(getAttributeSwatch({ name: 'Blue', swatch: '#0000ff' })).toBe('#0000ff');
  expect(getAttributeSwatch({ name: 'Blue' })).toBeUndefined();
  expect(getAttributeSwatch('Blue')).toBeUndefined();
});

it('defaults checkout to dollars when the currency is omitted', () => {
  expect(new URL(getCheckoutUrl('cart-123')).searchParams.get('cartCurrency')).toBe('USD');
});
