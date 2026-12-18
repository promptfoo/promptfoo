import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';

import { storage, useCart } from './useFourthwall';

import type { FourthwallCatalogItem } from './types';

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
  const { addToCart: addToCartApi, addBundleToCart: addBundleToCartApi } = cart;

  const [isCartOpen, setIsCartOpen] = useState(false);
  const [selectedProduct, setSelectedProduct] = useState<FourthwallCatalogItem | null>(null);
  const [couponCode, setCouponCode] = useState<string | null>(null);

  useEffect(() => {
    function ingestCouponFromUrl() {
      const params = new URLSearchParams(window.location.search);
      const coupon = params.get('coupon');
      if (!coupon) {
        return false;
      }
      const code = coupon.trim().toUpperCase();
      setCouponCode(code);
      storage.setItem(COUPON_STORAGE_KEY, code);
      params.delete('coupon');
      const query = params.toString();
      const { pathname, hash } = window.location;
      window.history.replaceState(
        window.history.state,
        '',
        `${pathname}${query ? '?' + query : ''}${hash}`,
      );
      return true;
    }

    if (!ingestCouponFromUrl()) {
      const stored = storage.getItem(COUPON_STORAGE_KEY);
      if (stored) {
        setCouponCode(stored);
      }
    }

    // Docusaurus uses pushState/replaceState for navigation
    window.addEventListener('popstate', ingestCouponFromUrl);

    // Patch pushState/replaceState to detect Docusaurus client-side navigation
    const originalPushState = window.history.pushState;
    const originalReplaceState = window.history.replaceState;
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
    ...cart,
    addToCart,
    addBundleToCart,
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
