import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { onTestFinished, vi } from 'vitest';
import { CartDrawer } from '../components/Store/CartDrawer';
import { CartProvider } from '../components/Store/CartProvider';
import StorePage from '../pages/store';
import { createBrowserHistory, router } from './storeRouter';

import type {
  FourthwallCart,
  FourthwallCatalogItem,
  FourthwallProduct,
  FourthwallVariant,
} from '../components/Store/types';

export function variant(id: string, size: string, inStock?: number): FourthwallVariant {
  return {
    id,
    name: size,
    sku: id,
    unitPrice: { value: 25, currency: 'USD' },
    stock: inStock === undefined ? { type: 'UNLIMITED' } : { type: 'LIMITED', inStock },
    images: [],
    attributes: { size },
  };
}

export const shirt: FourthwallProduct = {
  type: 'PRODUCT',
  id: 'shirt',
  name: 'Shirt',
  slug: 'shirt',
  description: '',
  state: { type: 'AVAILABLE' },
  access: { type: 'PUBLIC' },
  images: [],
  variants: [variant('shirt-small', 'Small')],
};

export const cartKey = 'promptfoo_cart_id';

interface StoreFixture {
  products?: FourthwallCatalogItem[];
  cart?: FourthwallCart;
  replies?: (FourthwallCart | Response | Promise<Response>)[];
}

export function mockStore({ products = [shirt], cart, replies = [] }: StoreFixture) {
  if (cart) localStorage.setItem(cartKey, cart.id);
  const api = vi.mocked(fetch);
  const post = vi.fn(async (_path: string, _body: unknown) => {
    const next = await replies.shift();
    return next instanceof Response ? next : Response.json(next);
  });
  api.mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const { origin, pathname, searchParams } = new URL(request.url);
    if (origin !== 'https://storefront-api.fourthwall.com') {
      throw new Error('Unexpected API origin');
    }
    if (request.method === 'POST') return post(pathname, await request.json());
    if (pathname === '/v1/collections/all/products') {
      const page = Number(searchParams.get('page'));
      return Response.json({ results: products.slice(page, page + 1) });
    }
    if (cart && pathname === `/v1/carts/${cart.id}`) return Response.json(cart);
    return new Response(null, { status: 404 });
  });
  onTestFinished(() => {
    api.mockReset();
    localStorage.clear();
  });
  return post;
}

vi.mock('@docusaurus/router', async () => (await import('./storeRouter')).router);

export function renderStore(options: StoreFixture) {
  const history = createBrowserHistory();
  const post = mockStore(options);
  const { unmount } = render(
    <router.Router history={history}>
      <CartProvider>
        <StorePage />
        <CartDrawer />
      </CartProvider>
    </router.Router>,
  );
  return { unmount, post, history };
}

export function checkout() {
  // jsdom omits navigation. Capture the destination from the real checkout click.
  const destination = {
    href: '',
    assign(url: string) {
      this.href = url;
    },
  };
  const navigation = vi.spyOn(window, 'location', 'get').mockReturnValue(destination as Location);
  try {
    fireEvent.click(screen.getByRole('button', { name: 'Checkout' }));
    return new URL(destination.href);
  } finally {
    navigation.mockRestore();
  }
}
