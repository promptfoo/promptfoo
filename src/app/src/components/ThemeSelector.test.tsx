import { mockBrowserProperty, mockMatchMedia } from '@app/tests/browserMocks';
import { renderWithProviders } from '@app/utils/testutils';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import ThemeSelector from './ThemeSelector';

const darkQuery = '(prefers-color-scheme: dark)';
const renderSelector = () => renderWithProviders(<ThemeSelector />);
const button = () => screen.getByRole('button', { name: /theme preference/i });
const stored = () => localStorage.getItem('darkMode');

function expectTheme(theme: 'dark' | 'light') {
  const root = document.documentElement;
  expect(root.style.colorScheme).toBe(theme);
  expect(root.getAttribute('data-theme')).toBe(theme === 'dark' ? 'dark' : null);
}

function systemTheme(dark: boolean) {
  const matchMedia = mockMatchMedia();
  const preference = matchMedia(darkQuery);
  Object.assign(preference, { matches: dark });
  mockBrowserProperty(window, 'matchMedia', (query: string) =>
    query === darkQuery ? preference : matchMedia(query),
  );
  return preference;
}

function changeTheme(preference: MediaQueryList, matches: boolean) {
  act(() => {
    Object.assign(preference, { matches });
    preference.dispatchEvent(Object.assign(new Event('change'), { matches }));
  });
}

beforeEach(() => {
  document.documentElement.style.colorScheme = '';
});

it('cycles from a saved light preference through system, dark and back to light', async () => {
  const user = userEvent.setup();
  systemTheme(true);
  localStorage.setItem('darkMode', 'false');
  renderSelector();
  expectTheme('light');
  expect(button()).toHaveAccessibleName(/Light theme. Switch to System theme/);

  await user.click(button());
  expect(button()).toHaveAccessibleName(/System theme \(dark\). Switch to Dark theme/);
  expectTheme('dark');
  expect(stored()).toBeNull();

  await user.click(button());
  expect(button()).toHaveAccessibleName(/Dark theme. Switch to Light theme/);
  expect(stored()).toBe('true');

  await user.click(button());
  expectTheme('light');
  expect(stored()).toBe('false');
});

it('follows OS changes until the user chooses an explicit preference', async () => {
  const user = userEvent.setup();
  const preference = systemTheme(true);
  renderSelector();
  expectTheme('dark');
  expect(stored()).toBeNull();
  changeTheme(preference, false);
  expectTheme('light');
  await user.click(button());
  expectTheme('dark');
  changeTheme(preference, true);
  changeTheme(preference, false);
  expectTheme('dark');
});

it('follows OS changes with legacy media listeners and unsubscribes on unmount', () => {
  const preference = systemTheme(false);
  Object.assign(preference, { addEventListener: undefined, removeEventListener: undefined });
  const { unmount } = renderSelector();
  expectTheme('light');
  changeTheme(preference, true);
  expectTheme('dark');
  unmount();
  const listener = vi.mocked(preference.addListener).mock.calls[0][0];
  expect(preference.removeListener).toHaveBeenCalledWith(listener);
});

it('uses the OS preference when storage reads are blocked', () => {
  systemTheme(true);
  mockBrowserProperty(window, 'localStorage', {
    getItem() {
      throw new Error('Storage blocked');
    },
  });
  renderSelector();
  expectTheme('dark');
});

it.each([
  ['missing', undefined],
  [
    'blocked',
    () => {
      throw new Error('Access denied');
    },
  ],
] as const)('defaults to light with %s matchMedia', (_case, matchMedia) => {
  mockBrowserProperty(window, 'matchMedia', matchMedia);
  renderSelector();
  expectTheme('light');
  expect(button()).toHaveAccessibleName(/System theme \(light\)/);
});

it('returns to the system preference when storage is cleared in another tab', () => {
  systemTheme(false);
  localStorage.setItem('darkMode', 'true');
  renderSelector();
  expectTheme('dark');
  localStorage.clear();
  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
  });
  expectTheme('light');
  expect(button()).toHaveAccessibleName(/System theme \(light\)/);
});
