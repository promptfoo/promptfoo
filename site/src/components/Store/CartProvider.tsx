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

  const [isCartOpen, setIsCartOpen] = useState(false);
  const [selectedProduct, setSelectedProduct] = useState<FourthwallCatalogItem | null>(null);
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
      url.searchParams.delete('coupon');
      originalReplaceState.call(window.history, window.history.state, '', url);
    }

    const stored = storage.getItem(COUPON_STORAGE_KEY);
    if (stored) {
      setCouponCode(stored);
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

  const openCart = useCallback(() => setIsCartOpen(true), []);
  const closeCart = useCallback(() => setIsCartOpen(false), []);

  const openProductModal = useCallback((product: FourthwallCatalogItem) => {
    setSelectedProduct(product);
  }, []);

  const closeProductModal = useCallback(() => {
    setSelectedProduct(null);
  }, []);

  function showCart(updated: FourthwallCart) {
    openCart();
    return updated;
  }

  const value: CartContextValue = {
    ...cart,
    addToCart: (...args) => cart.addToCart(...args).then(showCart),
    addBundleToCart: (...args) => cart.addBundleToCart(...args).then(showCart),
    isCartOpen,
    openCart,
    closeCart,
    selectedProduct,
    openProductModal,
    closeProductModal,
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
