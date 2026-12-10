import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  scrollToEventRecap,
  scrollToEventSection,
  scrollToEventSectionWithReducedMotion,
} from './eventScroll';

afterEach(() => vi.unstubAllGlobals());

it.each([
  ['legacy section', scrollToEventSection, 'smooth'],
  ['accessible section', scrollToEventSectionWithReducedMotion, 'auto'],
  ['recap', scrollToEventRecap, 'auto'],
] as const)(
  '%s offsets the target for the header and applies its motion policy',
  (_name, handler, reduced) => {
    const scroll = vi.fn();
    vi.stubGlobal('scrollTo', scroll);
    vi.stubGlobal('pageYOffset', 200);
    vi.stubGlobal('scrollY', 200);
    render(
      <>
        <a href="#recap" onClick={(event) => handler(event, '#recap')}>
          Read recap
        </a>
        <section id="recap" />
      </>,
    );
    const link = screen.getByRole('link');
    const target = document.getElementById('recap')!;
    target.getBoundingClientRect = () => new DOMRect(0, 100, 200, 80);
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
    }));
    expect(fireEvent.click(link)).toBe(false);
    expect(scroll).toHaveBeenCalledWith({ top: 220, behavior: reduced });
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    expect(fireEvent.click(link)).toBe(false);
    vi.stubGlobal('matchMedia', undefined);
    expect(fireEvent.click(link)).toBe(false);
    expect(scroll).toHaveBeenNthCalledWith(2, { top: 220, behavior: 'smooth' });
    expect(scroll).toHaveBeenNthCalledWith(3, { top: 220, behavior: 'smooth' });
    target.removeAttribute('id');
    expect(fireEvent.click(link)).toBe(false);
    expect(scroll).toHaveBeenCalledTimes(3);
  },
);
