import { readFileSync } from 'node:fs';
import path from 'node:path';

import { screen } from '@testing-library/dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { onRequest } from '../../functions/_middleware';

// Run the same standalone script Docusaurus serves, including its settings listener.
const script = readFileSync(path.resolve(__dirname, '../../static/js/consent.js'), 'utf8');
const runConsent = new Function(script);
const loaders = ['/js/scripts.js', 'https://www.googletagmanager.com/gtag/js?id=G-3TS8QLZQ93'];
const settings = '/docs/?lang=en#manage-cookies';

const scripts = () => Array.from(document.scripts, (s) => s.getAttribute('src')).sort();

const banner = () => screen.queryByRole('dialog', { name: 'Cookie consent' });

function visit(country?: string, choice?: '0' | '1') {
  if (country) document.cookie = `pf_country=${country}; Path=/`;
  if (choice) document.cookie = `pf_consent=${choice}; Path=/`;
  runConsent();
}

beforeEach(() => {
  vi.stubGlobal('__pf_scripts_loaded', undefined);
  vi.stubGlobal('__pf_manage_cookies', undefined);
  vi.spyOn(window, 'addEventListener');
});

afterEach(() => {
  for (const [name, handler] of vi.mocked(window.addEventListener).mock.calls) {
    window.removeEventListener(name, handler);
  }
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  document.documentElement.style.removeProperty('--pf-consent-height');
  document.head.querySelectorAll('script, #cc-styles').forEach((node) => node.remove());
  document.cookie = 'pf_country=; Path=/; Max-Age=0';
  document.cookie = 'pf_consent=; Path=/; Max-Age=0';
  history.replaceState(null, '', '/');
});

// Each ISO code selects a separate region subject to the opt-in policy.
const optedInRegions =
  'AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE IS LI NO GB CH';
it.each(optedInRegions.split(' '))(
  'asks a visitor in %s before loading tracking scripts',
  (country) => {
    visit(country);
    expect(banner()).toBeVisible();
    expect(scripts()).toEqual([]);
  },
);

it.each(['US', 'JP', undefined])('loads both trackers for a first visit from %s', (country) => {
  visit(country);
  expect(scripts()).toEqual(loaders);
  expect(banner()).toBeNull();
});

it('switches to the opt-in flow when the visitor travels from the US to France', async () => {
  document.cookie = 'pf_country=US; Path=/';
  const res = await onRequest({
    request: new Request('https://www.promptfoo.dev/docs/', {
      headers: { 'CF-IPCountry': 'FR', Cookie: document.cookie },
    }),
    next: async () => new Response('', { headers: { 'content-type': 'text/html' } }),
  });
  document.cookie = res.headers.get('set-cookie')!;
  runConsent();
  expect(banner()).toBeVisible();
  expect(scripts()).toEqual([]);
  expect(screen.getByRole('link', { name: 'Privacy policy' })).toHaveAttribute('href', '/privacy/');
});

it('records consent and loads the scripts once even after accepting again via Settings', () => {
  visit('DE');
  screen.getByRole('button', { name: 'Accept' }).click();
  expect(document.cookie.split('; ')).toContain('pf_consent=1');
  expect(banner()).toBeNull();
  expect(scripts()).toEqual(loaders);

  history.pushState(null, '', settings);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
  expect(location.href).toMatch(/\/docs\/\?lang=en$/);
  screen.getByRole('button', { name: 'Accept' }).click();
  expect(scripts()).toEqual(loaders);
});

it('reserves the measured banner height as text wraps and releases it on dismissal', () => {
  const disconnect = vi.fn();
  const observe = vi.fn();
  let resize!: () => void;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe = observe;
      disconnect = disconnect;
    },
  );
  const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
  bounds.mockReturnValue(new DOMRect(0, 0, 1280, 61.5));
  const height = () => document.documentElement.style.getPropertyValue('--pf-consent-height');
  const pageStyles = document.createElement('style');
  pageStyles.textContent = 'html { scroll-padding-top: 80px; scroll-padding-bottom: 10px; }';
  document.body.appendChild(pageStyles);

  visit('DE');
  expect(observe).toHaveBeenCalledWith(banner(), { box: 'border-box' });
  expect(height()).toBe('62px');
  bounds.mockReturnValue(new DOMRect(0, 0, 360, 122));
  resize();
  expect(height()).toBe('122px');
  expect(getComputedStyle(document.documentElement).scrollPaddingTop).toBe('80px');
  expect(getComputedStyle(document.documentElement).scrollPaddingBottom).toBe('128px');

  screen.getByRole('button', { name: 'Decline' }).click();
  expect(height()).toBe('');
  expect(getComputedStyle(document.documentElement).scrollPaddingBottom).toBe('10px');
  expect(disconnect).toHaveBeenCalledOnce();
});

it('only moves focus on explicit settings requests and returns it on dismissal', () => {
  const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  const trigger = document.createElement('a');
  trigger.href = '#manage-cookies';
  document.body.appendChild(trigger);
  trigger.focus();
  visit('DE');
  expect(trigger).toHaveFocus();
  expect(scroll).not.toHaveBeenCalled();

  history.pushState(null, '', settings);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
  expect(banner()).toHaveFocus();
  screen.getByRole('button', { name: 'Decline' }).click();
  expect(trigger).toHaveFocus();

  vi.stubGlobal('scrollY', 300);
  vi.spyOn(document.documentElement, 'scrollHeight', 'get')
    .mockReturnValueOnce(window.innerHeight + 300)
    .mockReturnValue(window.innerHeight + 425);
  history.pushState(null, '', settings);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
  expect(banner()).toHaveFocus();
  expect(scroll).toHaveBeenCalledWith({ top: window.innerHeight + 425, behavior: 'instant' });
  screen.getByRole('button', { name: 'Accept' }).click();
  expect(trigger).toHaveFocus();
  expect(document.documentElement.style.getPropertyValue('--pf-consent-height')).toBe('');
});

it.each(['never accepted', 'accepted this visit', 'accepted last visit'])(
  'reloads on withdrawal only if trackers started (%s)',
  (choice) => {
    const accepted = choice !== 'never accepted';
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    visit('FR', choice === 'accepted last visit' ? '1' : undefined);
    if (choice === 'accepted this visit') screen.getByRole('button', { name: 'Accept' }).click();
    if (accepted) {
      expect(banner()).toBeNull();
      expect(scripts()).toEqual(loaders);
      (window as typeof window & { __pf_manage_cookies: () => void }).__pf_manage_cookies();
    }
    screen.getByRole('button', { name: 'Decline' }).click();
    expect(document.cookie.split('; ')).toContain('pf_consent=0');
    expect(banner()).toBeNull();
    expect(reload).toHaveBeenCalledTimes(accepted ? 1 : 0);
    if (!accepted) expect(scripts()).toEqual([]);
  },
);

it.each(['DE', 'US', undefined])('respects a prior decline in %s', (country) => {
  visit(country, '0');
  expect(banner()).toBeNull();
  expect(scripts()).toEqual([]);
});

it.each(['0', '1', undefined] as const)(
  'preserves the choice %s while settings are open',
  (choice) => {
    history.replaceState(null, '', settings);
    visit('US', choice);
    if (choice) expect(document.cookie.split('; ')).toContain(`pf_consent=${choice}`);
    expect(banner()).toBeVisible();
    expect(scripts()).toEqual([]);
    expect(location.href).toMatch(/\/docs\/\?lang=en$/);
  },
);
