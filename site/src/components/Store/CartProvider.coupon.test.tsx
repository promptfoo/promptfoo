import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { renderStore } from '../../test/store';

const key = 'promptfoo_coupon_code';
const route = () => location.pathname + location.search + location.hash;
async function shop() {
  const view = renderStore({ products: [] });
  await screen.findByText('No products available.');
  return view;
}

afterEach(() => {
  history.replaceState(null, '', '/');
});

it.each([
  ['/store?coupon=%20&co%75pon=save10&q=a%20b~', '/store?q=a%20b~'],
  ['/store?coupon=save10#size-guide', '/store#size-guide'],
  ['/discount-25%25/?coupon=save10', '/discount-25%25/'],
  ['/s%2574ore/?coupon=save10', '/s%2574ore/'],
  ['/store?coupon=save10&utm_source=mail#size-guide', '/store?utm_source=mail#size-guide'],
])('shows the coupon and preserves the original history entry at %s', async (entry, remaining) => {
  const state = { key: 'entry', position: 'store-entry', state: { existing: true } };
  history.replaceState(state, '', entry);
  const length = history.length;
  await shop();
  expect(screen.getByText('SAVE10')).toBeVisible();
  expect(localStorage.getItem(key)).toBe('SAVE10');
  expect(route()).toBe(remaining);
  expect(history.state).toEqual(state);
  expect(history.length).toBe(length);
});

it('replaces the coupon after navigation, restores it on return and lets the buyer copy or dismiss it', async () => {
  const user = userEvent.setup();
  localStorage.setItem(key, 'SAVE10');
  history.replaceState(null, '', '/store?coupon=%20');
  const view = await shop();
  expect(route()).toBe('/store');
  expect(screen.getByText('SAVE10')).toBeVisible();
  act(() => {
    view.history.push('/store?coupon=save20&campaign=summer#size%20guide', {
      position: 'new-route',
    });
  });
  expect(screen.getByText('SAVE20')).toBeVisible();
  expect(route()).toBe('/store?campaign=summer#size%20guide');
  // Docusaurus resets focus only on PUSH.
  expect(view.history.action).toBe('PUSH');
  expect(view.history.location.search).toBe('?campaign=summer');
  expect(history.state.state).toEqual({ position: 'new-route' });
  view.unmount();
  await shop();
  await user.click(screen.getByRole('button', { name: 'Copy promo code' }));
  expect(await navigator.clipboard.readText()).toBe('SAVE20');
  await user.click(screen.getByRole('button', { name: 'Dismiss promo code' }));
  expect(localStorage.getItem(key)).toBeNull();
  expect(screen.queryByText('SAVE20')).toBeNull();
});

it('keeps the code available and preserves the fragment when storage rejects the coupon', async () => {
  history.replaceState(null, '', '/store?coupon=save10#size-guide');
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage unavailable', 'SecurityError');
  });
  await shop();
  expect(screen.getByText('SAVE10')).toBeVisible();
  expect(route()).toBe('/store#size-guide');
});
