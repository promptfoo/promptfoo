import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, onTestFinished, vi } from 'vitest';
import { cartKey, mockStore, variant } from '../../test/store';
import {
  formatPrice,
  getAttributeSwatch,
  getCheckoutUrl,
  isInStock,
  stripHtml,
  useCart,
} from './useFourthwall';

it.each(['getItem', 'setItem', 'removeItem'] as const)(
  'creates a usable cart when storage rejects %s',
  async (method) => {
    if (method === 'removeItem') localStorage.setItem(cartKey, 'expired');
    const storage = vi.spyOn(Storage.prototype, method).mockImplementation(() => {
      throw new Error('Storage unavailable');
    });
    onTestFinished(() => storage.mockRestore());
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

it('treats zero, missing and unknown stock as unavailable', () => {
  expect(isInStock({ type: 'LIMITED', quantity: 0 })).toBe(false);
  expect(isInStock({ type: 'LIMITED' })).toBe(false);
  expect(isInStock({ type: 'UNKNOWN', quantity: 1 })).toBe(false);
});

it('uses a color swatch only when one is supplied', () => {
  expect(getAttributeSwatch({ name: 'Blue', swatch: '#0000ff' })).toBe('#0000ff');
  expect(getAttributeSwatch({ name: 'Blue' })).toBeUndefined();
  expect(getAttributeSwatch('Blue')).toBeUndefined();
});

it('defaults checkout to dollars when the currency is omitted', () => {
  expect(new URL(getCheckoutUrl('cart-123')).searchParams.get('cartCurrency')).toBe('USD');
});
