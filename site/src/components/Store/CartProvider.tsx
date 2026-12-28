import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';

import { useHistory } from '@docusaurus/router';
import { useCart } from './useFourthwall';

import type { FourthwallCart, FourthwallCartItem, FourthwallCatalogItem } from './types';

const COUPON_STORAGE_KEY = 'promptfoo_coupon_code';

interface CartContextValue {
  // Cart state
  cart: FourthwallCart | null;
  isLoading: boolean;
  error: string | null;
  itemCount: number;

  // Cart actions
  addToCart: (variantId: string, quantity?: number) => Promise<FourthwallCart | undefined>;
  addBundleToCart: (bundleId: string, variantIds: string[]) => Promise<FourthwallCart | undefined>;
  removeFromCart: (item: FourthwallCartItem) => Promise<FourthwallCart | undefined>;
  updateQuantity: (
    item: FourthwallCartItem,
    quantity: number,
  ) => Promise<FourthwallCart | undefined>;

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
  const history = useHistory();
  const {
    cart,
    isLoading,
    error,
    itemCount,
    addToCart: addToCartApi,
    addBundleToCart: addBundleToCartApi,
    removeFromCart: removeFromCartApi,
    updateQuantity: updateQuantityApi,
  } = useCart();

  const [isCartOpen, setIsCartOpen] = useState(false);
  const [selectedProduct, setSelectedProduct] = useState<FourthwallCatalogItem | null>(null);
  const [couponCode, setCouponCode] = useState<string | null>(null);

  // Stored coupons remain a fallback when StrictMode replays effects after URL cleanup.
  useEffect(() => {
    try {
      const stored = localStorage.getItem(COUPON_STORAGE_KEY);
      if (stored) {
        setCouponCode((current) => current ?? stored);
      }
    } catch {
      // Private browsing
    }
  }, []);

  useEffect(() => {
    const applyCoupon = (location: typeof history.location) => {
      const urlCoupon = new URLSearchParams(location.search).getAll('coupon').find(Boolean);
      if (!urlCoupon || history.location !== location) {
        return;
      }
      const code = urlCoupon.trim().toUpperCase();
      setCouponCode(code);
      try {
        localStorage.setItem(COUPON_STORAGE_KEY, code);
      } catch {
        // Storage may be unavailable.
      }
      // Keep the encoded pathname, browser entry metadata and PUSH action that
      // Docusaurus uses to reset focus. Router v4 shares this location with listeners.
      const url = new URL(window.location.href);
      // URLSearchParams.delete re-encodes unrelated values and bare flags.
      const fields = url.search
        .slice(1)
        .split('&')
        .filter((field) => !new URLSearchParams(`?${field}`).has('coupon'));
      url.search = fields.length ? `?${fields.join('&')}` : '';
      window.history.replaceState(window.history.state, '', url.href);
      location.search = url.search;
    };

    // Observe each transition, including destinations React batches out of the render.
    applyCoupon(history.location);
    return history.listen(applyCoupon);
  }, [history]);

  const clearCoupon = useCallback(() => {
    setCouponCode(null);
    try {
      localStorage.removeItem(COUPON_STORAGE_KEY);
    } catch {
      // Private browsing
    }
  }, []);

  const openCart = useCallback(() => setIsCartOpen(true), []);
  const closeCart = useCallback(() => setIsCartOpen(false), []);

  const openProductModal = useCallback((product: FourthwallCatalogItem) => {
    setSelectedProduct(product);
  }, []);

  const closeProductModal = useCallback(() => {
    setSelectedProduct(null);
  }, []);

  // Wrap addToCart to automatically open cart drawer on success
  const addToCart = useCallback(
    async (variantId: string, quantity: number = 1) => {
      const result = await addToCartApi(variantId, quantity);
      if (result) {
        setIsCartOpen(true);
      }
      return result;
    },
    [addToCartApi],
  );

  const addBundleToCart = useCallback(
    async (bundleId: string, variantIds: string[]) => {
      const result = await addBundleToCartApi(bundleId, variantIds);
      if (result) {
        setIsCartOpen(true);
      }
      return result;
    },
    [addBundleToCartApi],
  );

  const value: CartContextValue = {
    cart,
    isLoading,
    error,
    itemCount,
    addToCart,
    addBundleToCart,
    removeFromCart: removeFromCartApi,
    updateQuantity: updateQuantityApi,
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
