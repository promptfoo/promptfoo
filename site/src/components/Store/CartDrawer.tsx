import React from 'react';

import AddIcon from '@mui/icons-material/Add';
import CloseIcon from '@mui/icons-material/Close';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutlineOutlined';
import RemoveIcon from '@mui/icons-material/Remove';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import Divider from '@mui/material/Divider';
import Drawer from '@mui/material/Drawer';
import IconButton from '@mui/material/IconButton';
import Typography from '@mui/material/Typography';
import { useCartContext } from './CartProvider';
import { useCopyToClipboard } from './useCopyToClipboard';
import { formatPrice, getAttributeName, getCheckoutUrl } from './useFourthwall';

import type { FourthwallCartItem } from './types';

export function CartDrawer() {
  const {
    cart,
    isCartOpen,
    closeCart,
    removeFromCart,
    updateQuantity,
    isLoading,
    couponCode,
    error,
  } = useCartContext();
  const { copied: copiedInDrawer, handleCopy: handleCopyInDrawer } = useCopyToClipboard(couponCode);

  const groups = new Map<string, FourthwallCartItem[]>();
  for (const item of cart?.items ?? []) {
    const key = item.groupedBy?.groupedId ?? item.variant.id;
    const items = groups.get(key) ?? [];
    items.push(item);
    groups.set(key, items);
  }

  const handleCheckout = () => {
    if (cart?.id) {
      // Get currency from first item in cart, or default to USD
      const currency = cart.items[0]?.variant?.unitPrice?.currency || 'USD';
      window.location.href = getCheckoutUrl(cart.id, currency);
    }
  };

  return (
    <Drawer
      anchor="right"
      open={isCartOpen}
      onClose={closeCart}
      slotProps={{
        paper: {
          sx: {
            width: { xs: '100%', sm: '400px' },
            maxWidth: '100vw',
            // Support safe area insets for notched phones
            paddingTop: 'env(safe-area-inset-top)',
            paddingBottom: 'env(safe-area-inset-bottom)',
          },
        },
      }}
    >
      {/* Header */}
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          px: 2,
          py: { xs: 1.5, sm: 2 },
          borderBottom: '1px solid var(--ifm-color-emphasis-300)',
          minHeight: { xs: 56, sm: 64 },
        }}
      >
        <Typography
          variant="h6"
          sx={{ fontWeight: 600, fontSize: { xs: '1.1rem', sm: '1.25rem' } }}
        >
          Cart
        </Typography>
        <IconButton
          onClick={closeCart}
          aria-label="Close cart"
          sx={{
            minWidth: 44,
            minHeight: 44,
          }}
        >
          <CloseIcon />
        </IconButton>
      </Box>

      {error && (
        <Alert severity="error" sx={{ mx: 2 }}>
          {error}
        </Alert>
      )}

      {/* Cart items */}
      <Box
        sx={{
          flex: 1,
          overflow: 'auto',
          p: 2,
          WebkitOverflowScrolling: 'touch',
        }}
      >
        {!cart || cart.items.length === 0 ? (
          <Box
            sx={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              height: '260px',
              gap: 1.5,
              px: 3,
            }}
          >
            <Typography
              variant="body1"
              sx={{ color: 'var(--ifm-color-emphasis-600)', fontWeight: 500 }}
            >
              Your cart is empty
            </Typography>
            <Button
              variant="outlined"
              size="small"
              onClick={closeCart}
              sx={{
                borderColor: 'var(--ifm-color-emphasis-400)',
                color: 'var(--ifm-font-color-base)',
                borderRadius: '8px',
                textTransform: 'none',
                fontWeight: 500,
                '&:hover': {
                  borderColor: 'var(--ifm-color-emphasis-600)',
                  backgroundColor: 'var(--ifm-background-surface-color)',
                },
              }}
            >
              Continue shopping
            </Button>
          </Box>
        ) : (
          <Box
            sx={{
              display: 'flex',
              flexDirection: 'column',
              gap: 2,
              opacity: isLoading ? 0.6 : 1,
              transition: 'opacity 0.2s ease-in-out',
              pointerEvents: isLoading ? 'none' : 'auto',
            }}
          >
            {Array.from(groups.entries()).map(([key, items]) => {
              const item = items[0];
              // Get image from variant first, then product, with fallbacks
              const image = item.variant?.images?.[0] || item.variant?.product?.images?.[0] || null;
              const productName = items
                .map((entry) => entry.variant?.product?.name || entry.variant?.name || 'Product')
                .join(' + ');

              return (
                <Box
                  key={key}
                  sx={{
                    display: 'flex',
                    gap: 2,
                    pb: 2,
                    borderBottom: '1px solid var(--ifm-color-emphasis-200)',
                  }}
                >
                  {/* Product image */}
                  <Box
                    sx={{
                      width: 80,
                      height: 80,
                      flexShrink: 0,
                      backgroundColor: 'var(--ifm-background-surface-color)',
                      overflow: 'hidden',
                    }}
                  >
                    {image && (
                      <Box
                        component="img"
                        src={image.url}
                        alt={productName}
                        sx={{
                          width: '100%',
                          height: '100%',
                          objectFit: 'cover',
                        }}
                      />
                    )}
                  </Box>

                  {/* Product details */}
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Typography
                      variant="body2"
                      sx={{
                        fontWeight: 600,
                        mb: 0.5,
                      }}
                    >
                      {productName}
                    </Typography>

                    {items.map((entry) => (
                      <Typography
                        key={entry.variant.id}
                        variant="caption"
                        sx={{ color: 'text.secondary', display: 'block' }}
                      >
                        {Object.entries(entry.variant.attributes ?? {})
                          .filter(([key]) => key !== 'description')
                          .map(([, value]) => getAttributeName(value))
                          .join(' / ')}
                      </Typography>
                    ))}
                    {item.groupedBy ? (
                      <Typography variant="caption" sx={{ display: 'block', mt: 0.5 }}>
                        Bundle pricing applied at checkout
                      </Typography>
                    ) : (
                      item.variant?.unitPrice && (
                        <Typography variant="body2" sx={{ mt: 0.5 }}>
                          {formatPrice(item.variant.unitPrice)}
                        </Typography>
                      )
                    )}

                    {/* Quantity controls */}
                    <Box
                      sx={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 1,
                        mt: 1,
                      }}
                    >
                      <IconButton
                        size="small"
                        onClick={() => {
                          if (item.quantity > 1) {
                            void updateQuantity(item, item.quantity - 1).catch(() => {});
                          }
                        }}
                        disabled={isLoading || item.quantity <= 1}
                        sx={{
                          border: '1px solid var(--ifm-color-emphasis-300)',
                          borderRadius: '4px',
                          p: 0.5,
                          minWidth: 36,
                          minHeight: 36,
                          touchAction: 'manipulation',
                        }}
                        aria-label="Decrease quantity"
                      >
                        <RemoveIcon fontSize="small" />
                      </IconButton>

                      <Typography variant="body2" sx={{ minWidth: 28, textAlign: 'center' }}>
                        {item.quantity}
                      </Typography>

                      <IconButton
                        size="small"
                        onClick={() => void updateQuantity(item, item.quantity + 1).catch(() => {})}
                        disabled={isLoading || item.quantity >= 99}
                        sx={{
                          border: '1px solid var(--ifm-color-emphasis-300)',
                          borderRadius: '4px',
                          p: 0.5,
                          minWidth: 36,
                          minHeight: 36,
                          touchAction: 'manipulation',
                        }}
                        aria-label="Increase quantity"
                      >
                        <AddIcon fontSize="small" />
                      </IconButton>

                      <IconButton
                        size="small"
                        onClick={() => void removeFromCart(item).catch(() => {})}
                        disabled={isLoading}
                        sx={{
                          ml: 'auto',
                          minWidth: 36,
                          minHeight: 36,
                          touchAction: 'manipulation',
                        }}
                        aria-label="Remove item"
                      >
                        <DeleteOutlineIcon fontSize="small" />
                      </IconButton>
                    </Box>
                  </Box>
                </Box>
              );
            })}
          </Box>
        )}
      </Box>

      {/* Footer with total and checkout */}
      {cart && cart.items.length > 0 && (
        <Box sx={{ p: 2, borderTop: '1px solid var(--ifm-color-emphasis-300)' }}>
          {cart.subtotal && (
            <Box
              sx={{
                display: 'flex',
                justifyContent: 'space-between',
                mb: 2,
              }}
            >
              <Typography variant="body1" sx={{ fontWeight: 600 }}>
                Subtotal
              </Typography>
              <Typography variant="body1" sx={{ fontWeight: 600 }}>
                {formatPrice(cart.subtotal)}
              </Typography>
            </Box>
          )}

          <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', mb: 2 }}>
            Shipping and taxes calculated at checkout
          </Typography>

          <Divider sx={{ mb: 2 }} />

          {couponCode && (
            <Box
              sx={{
                display: 'flex',
                alignItems: 'center',
                gap: 1,
                mb: 2,
                p: 1.5,
                backgroundColor: 'var(--ifm-color-success-contrast-background)',
                borderRadius: '8px',
                border: '1px solid var(--ifm-color-success-dark)',
              }}
            >
              <Typography
                variant="caption"
                sx={{ flex: 1, color: 'var(--ifm-color-success-darkest)' }}
              >
                Enter code{' '}
                <Box component="span" sx={{ fontWeight: 700, fontFamily: 'monospace' }}>
                  {couponCode}
                </Box>{' '}
                at checkout
              </Typography>
              <IconButton
                size="small"
                onClick={handleCopyInDrawer}
                aria-label="Copy promo code"
                title={copiedInDrawer ? 'Copied!' : 'Copy code'}
                sx={{ color: 'var(--ifm-color-success-darkest)', p: 0.5 }}
              >
                <ContentCopyIcon sx={{ fontSize: '0.9rem' }} />
              </IconButton>
              {copiedInDrawer && (
                <Typography
                  variant="caption"
                  sx={{ color: 'var(--ifm-color-success-darkest)', fontWeight: 500 }}
                >
                  Copied!
                </Typography>
              )}
            </Box>
          )}

          <Button
            variant="contained"
            fullWidth
            size="large"
            onClick={handleCheckout}
            disabled={isLoading}
            sx={{
              py: { xs: 1.75, sm: 1.5 },
              minHeight: { xs: 48, sm: 44 },
              backgroundColor: 'var(--ifm-color-primary-darker)',
              borderRadius: '8px',
              textTransform: 'uppercase',
              letterSpacing: '0.05em',
              touchAction: 'manipulation',
              '&:hover': {
                backgroundColor: 'var(--ifm-color-primary-darkest)',
              },
            }}
          >
            {isLoading ? (
              <CircularProgress size={20} sx={{ color: 'var(--ifm-button-color, #fff)' }} />
            ) : (
              'Continue to Fourthwall checkout'
            )}
          </Button>
        </Box>
      )}
    </Drawer>
  );
}
