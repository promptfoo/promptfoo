import { createElement } from 'react';

import * as router from '@docusaurus/router';
import { render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import NavbarColorModeToggle from '../theme/Navbar/ColorModeToggle';

afterEach(() => vi.restoreAllMocks());

it.each([
  ['/docs', true],
  ['/docs/', true],
  ['/docs/configuration', true],
  ['/docs-other', false],
  ['/events', false],
  ['/events/', false],
  ['/events/blackhat-2026', true],
  ['/events/blackhat-2026/recap', true],
  ['/store', true],
  ['/store/', true],
  ['/store/other', false],
  ['/blog/ai-security', false],
  ['/', false],
] as const)('shows the theme toggle on %s: %s', (pathname, expected) => {
  vi.spyOn(router, 'useLocation').mockReturnValue({ pathname } as ReturnType<
    typeof router.useLocation
  >);
  render(createElement(NavbarColorModeToggle));
  expect(screen.queryByRole('button', { name: /theme/i }) !== null).toBe(expected);
});
