import React from 'react';

import { cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import NavMenuCard from '../components/NavMenuCard';
import { useNavbarHeight } from '../hooks/useNavbarHeight';
import FooterLayout from '../theme/Footer/Layout';
import FooterLinks from '../theme/Footer/Links/MultiColumn';
import 'infima/dist/css/default/default.css';
import '../css/custom.css';

declare const __FOOTER_CONFIG__: { links: React.ComponentProps<typeof FooterLinks>['columns'] };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.documentElement.style.removeProperty('--pf-consent-height');
  document.documentElement.style.removeProperty('font-size');
});

it('corrects a native heading jump once when the enlarged navbar wraps', async () => {
  await page.viewport(997, 768);
  document.documentElement.style.fontSize = '200%';
  const { getByRole } = render(
    <>
      <nav className="theme-layout-navbar navbar navbar--fixed-top" style={{ height: 186 }} />
      <main className="theme-layout-main" style={{ paddingBlock: '100vh' }}>
        <h2 id="configuration" style={{ scrollMarginTop: 'calc(var(--ifm-navbar-height) + 16px)' }}>
          Configuration
        </h2>
      </main>
    </>,
  );
  const heading = getByRole('heading');
  const top = () => heading.getBoundingClientRect().top;
  const header = getByRole('navigation');
  const url = location.href;
  try {
    location.hash = heading.id;
    await expect.poll(top).toBeLessThan(header.offsetHeight);
    renderHook(useNavbarHeight);
    await expect.poll(top).toBeGreaterThanOrEqual(header.offsetHeight);

    window.scrollBy({ top: 80, behavior: 'instant' });
    header.style.height = '150px';
    await expect.poll(() => getComputedStyle(heading).scrollMarginTop).toBe('166px');
    expect(top()).toBeLessThan(header.offsetHeight);
  } finally {
    history.replaceState(history.state, '', url);
  }
});

it('keeps the desktop menu reachable at the sidebar breakpoint and returns focus on Escape', async () => {
  await page.viewport(997, 375);
  document.documentElement.style.fontSize = '14px';
  const items = Array.from({ length: 8 }, (_, i) => ({ label: `Page ${i}`, to: `/${i}/` }));
  document.documentElement.style.setProperty('--pf-consent-height', '64px');
  render(
    <nav className="navbar">
      <div className="navbar__inner">
        <div style={{ width: 340 }} />
        <NavMenuCard label="Products" items={items} />
      </div>
    </nav>,
  );

  const trigger = page.getByRole('button', { name: 'Products' });
  await commands.tap(trigger.selector);
  const last = page.getByRole('link', { name: 'Page 7' });
  await expect.element(last).toBeVisible();
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
  last.element().scrollIntoView({ block: 'nearest' });
  expect(last.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(innerHeight - 64);
  last.element().focus();
  await userEvent.keyboard('{Escape}');
  await expect.element(trigger).toHaveFocus();
  await expect.element(trigger).toHaveAttribute('aria-expanded', 'false');

  await page.viewport(996, 375);
  expect(trigger.elements()).toHaveLength(0);
});

it('keeps Cookie settings clickable when the docs back-to-top button overlaps the footer', async () => {
  await page.viewport(390, 844);
  const open = vi.fn();
  vi.stubGlobal('__pf_manage_cookies', open);
  render(
    <div className="docs-wrapper">
      <button
        className="theme-back-to-top-button"
        type="button"
        style={{
          position: 'fixed',
          right: '1.3rem',
          width: '3rem',
          height: '3rem',
          zIndex: 'calc(var(--ifm-z-index-fixed) - 1)',
        }}
      >
        Top
      </button>
      <div style={{ height: '100vh' }} />
      <FooterLayout
        style="light"
        logo={null}
        links={<FooterLinks columns={__FOOTER_CONFIG__.links} />}
        copyright="Promptfoo"
      />
    </div>,
  );

  const footer = page.getByRole('contentinfo');
  expect(footer.getByRole('link').elements()).toHaveLength(15);
  const settings = footer.getByRole('link', { name: 'Cookie settings' });
  window.scrollTo({
    top: document.documentElement.scrollHeight - innerHeight - 25,
    behavior: 'instant',
  });
  await commands.tap(settings.selector);
  expect(open).toHaveBeenCalledOnce();

  document.documentElement.style.setProperty('--pf-consent-height', '125px');
  const backToTop = page.getByRole('button', { name: 'Top' });
  expect(backToTop.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(innerHeight - 125);

  document.documentElement.style.fontSize = '200%';
  await page.viewport(320, 568);
  expect(footer.element().scrollWidth).toBeLessThanOrEqual(innerWidth);
});
