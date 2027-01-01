import React from 'react';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import NavMenuCard from './index';
import styles from './styles.module.css';

afterEach(() => {
  cleanup();
  document.adoptedStyleSheets = [];
});

it.each([
  { layout: 'the desktop navbar', width: 1280 },
  { layout: 'the mobile sidebar', width: 390 },
])('shows an open menu in $layout when the closed rules come last', async ({ width }) => {
  await page.viewport(width, 800);
  // The production build merges rules that share the same declarations. That once moved the
  // open rule ahead of the closed one, and every open menu stayed invisible. Repeating the
  // closed rules after all the others puts them in that order here.
  const closedRulesLast = new CSSStyleSheet();
  closedRulesLast.replaceSync(`
    .${styles.navMenuCardDropdown} { opacity: 0; visibility: hidden; }
    @media (max-width: 996px) { .${styles.navMenuCardDropdown} { max-height: 0; } }
  `);
  document.adoptedStyleSheets = [closedRulesLast];
  render(
    <NavMenuCard
      label="Log in"
      items={[{ label: 'Promptfoo account', href: 'https://promptfoo.app/' }]}
    />,
  );
  const trigger = screen.getByRole('button', { name: 'Log in' });
  const menu = document.getElementById(trigger.getAttribute('aria-controls')!)!;
  expect(getComputedStyle(menu).visibility).toBe('hidden');

  fireEvent.click(trigger);
  // Tab can arrive before the first frame of the opening animation.
  const account = screen.getByRole('link', { name: 'Promptfoo account' });
  account.focus();
  expect(document.activeElement).toBe(account);
  await expect.poll(() => getComputedStyle(menu).opacity).toBe('1');
  await expect.poll(() => menu.getBoundingClientRect().height).toBeGreaterThan(40);
});
