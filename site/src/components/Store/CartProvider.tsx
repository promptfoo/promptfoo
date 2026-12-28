import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';

import { storage, useCart } from './useFourthwall';

import type { FourthwallCart, FourthwallCatalogItem } from './types';

const COUPON_STORAGE_KEY = 'promptfoo_coupon_code';

interface CartContextValue extends ReturnType<typeof useCart> {
  // Cart drawer state
  isCartOpen: boolean;
  openCart: () => void;
  closeCart: () => void;

  // Product modal state
  selectedProduct: FourthwallCatalogItem | null;
  openProductModal: (product: FourthwallCatalogItem) => void;
  closeProductModal: () => void;

  // Coupon state
  couponCode: string | null;
  clearCoupon: () => void;
}

const CartContext = createContext<CartContextValue | null>(null);

export function CartProvider({ children }: { children: React.ReactNode }) {
  const cart = useCart();

  const [panel, setPanel] = useState<'cart' | { product: FourthwallCatalogItem } | null>(null);
  const [couponCode, setCouponCode] = useState<string | null>(null);

  useEffect(() => {
    const { pushState: originalPushState, replaceState: originalReplaceState } = window.history;

    function ingestCouponFromUrl() {
      const url = new URL(window.location.href);
      if (!url.searchParams.has('coupon')) {
        return;
      }
      const code = url.searchParams
        .getAll('coupon')
        .find((value) => value.trim())
        ?.trim()
        .toUpperCase();
      if (code) {
        setCouponCode(code);
        storage.setItem(COUPON_STORAGE_KEY, code);
      }
      // Keep unrelated query bytes intact (e.g. encoded spaces and signed links).
      url.search = url.search
        .slice(1)
        .split('&')
        .filter((part) => !new URLSearchParams('&' + part).has('coupon'))
        .join('&');
      originalReplaceState.call(window.history, window.history.state, '', url);
    }

    const stored = storage.getItem(COUPON_STORAGE_KEY);
    if (stored) {
      setCouponCode((current) => current ?? stored);
    }
    ingestCouponFromUrl();
    window.addEventListener('popstate', ingestCouponFromUrl);

    // Docusaurus also navigates via pushState and replaceState.
    window.history.pushState = function (...args) {
      originalPushState.apply(this, args);
      ingestCouponFromUrl();
    };
    window.history.replaceState = function (...args) {
      originalReplaceState.apply(this, args);
      ingestCouponFromUrl();
    };

    return () => {
      window.removeEventListener('popstate', ingestCouponFromUrl);
      window.history.pushState = originalPushState;
      window.history.replaceState = originalReplaceState;
    };
  }, []);

  const clearCoupon = useCallback(() => {
    setCouponCode(null);
    storage.removeItem(COUPON_STORAGE_KEY);
  }, []);

  const closePanel = useCallback(() => setPanel(null), []);

  function showCart(updated: FourthwallCart) {
    // A delayed add should not replace a modal the buyer opened in the meantime.
    setPanel((current) => (current === panel ? 'cart' : current));
    return updated;
  }

  const value: CartContextValue = {
    ...cart,
    addToCart: (...args) => cart.addToCart(...args).then(showCart),
    addBundleToCart: (...args) => cart.addBundleToCart(...args).then(showCart),
    isCartOpen: panel === 'cart',
    openCart: () => setPanel('cart'),
    closeCart: closePanel,
    selectedProduct: panel === 'cart' ? null : (panel?.product ?? null),
    openProductModal: (product) => setPanel({ product }),
    closeProductModal: closePanel,
    couponCode,
    clearCoupon,
  };

  return <CartContext.Provider value={value}>{children}</CartContext.Provider>;
}

export function useCartContext() {
  const context = useContext(CartContext);
  if (!context) {
    throw new Error('useCartContext must be used within a CartProvider');
  }
  return context;
}
