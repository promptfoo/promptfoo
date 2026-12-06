import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatEventDate, getEventBySlug } from '../../data/events';
import BlackHat from './blackhat-2026';
import DefCon from './defcon-2026';

const liveInvite =
  /\b(?:find (?:us|the team|promptfoo)|where to find us|visit (?:us|openai booth)|meet us|join us|see you|see promptfoo test|stop by|attending black hat|our booth (?:opens|is open)|what we're demoing|wait for the conference|register now|rsvp|runs Aug|is open)\b/i;
function normalizedDates(text: string) {
  return text.replace(/August|Aug\./gi, 'Aug').replace(/(\d)\s*[–-]\s*(?=\d)/g, '$1-');
}

const sharedBooth = /with OpenAI|OpenAI presence|OpenAI crew|Promptfoo x DEF CON/i;

afterEach(() => vi.unstubAllGlobals());

describe.each([
  {
    slug: 'blackhat-2026',
    Page: BlackHat,
    booth: '2967',
    venue: 'Mandalay Bay',
    dates: '1-6',
    boothDates: '4-6',
    closing: '2026-08-06T16:00:00-07:00',
    boothLabel: /Business Hall and booth:\s*Aug 4-6/i,
    otherPage: /DEF CON 34/i,
    otherSlug: 'defcon-2026',
  },
  {
    slug: 'defcon-2026',
    Page: DefCon,
    booth: '1412',
    venue: 'West Hall',
    dates: '6-9',
    boothDates: '7-9',
    closing: '2026-08-09T16:00:00-07:00',
    boothLabel: /Booth #1412:\s*Aug 7-9/i,
    otherPage: /Black Hat USA 2026/i,
    otherSlug: 'blackhat-2026',
  },
])(
  '$slug',
  ({ slug, Page, booth, venue, dates, boothDates, closing, boothLabel, otherPage, otherSlug }) => {
    const exhibitor = new RegExp(`OpenAI booth #${booth}`, 'i');

    function expectRecap(description: string) {
      expect(description).toMatch(exhibitor);
      expect(description).not.toMatch(sharedBooth);
      expect(description).not.toMatch(liveInvite);
    }

    it('archives the card and featured description with the historical conference and booth dates', () => {
      const card = getEventBySlug(slug)!;
      expect(card).toMatchObject({
        type: 'conference',
        booth: `Booth #${booth}`,
        endDate: closing,
        customPageUrl: `/events/${slug}`,
      });
      expect(card.registrationUrl).toBeUndefined();
      expect(formatEventDate(card.startDate, card.endDate)).toBe(`Aug ${dates}, 2026`);
      for (const description of [card.description, card.fullDescription!]) {
        expectRecap(description);
        expect(normalizedDates(description)).toContain(`Aug ${boothDates}`);
        expect(description).not.toMatch(/Aug(?:ust)?\.?\s*5\s*[–-]\s*6/i);
      }
    });

    it('publishes the dates, venue and exhibitor on the recap and both social cards', () => {
      const { container } = render(<Page />);
      expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
      const datesOnPage = normalizedDates(container.textContent!);
      expect(datesOnPage).toContain(`Conference: Aug ${dates}, 2026`);
      expect(datesOnPage).toMatch(boothLabel);
      expect(container).toHaveTextContent(venue);
      expect(container).toHaveTextContent(/past event/i);
      expect(container).toHaveTextContent(/Promptfoo is part of OpenAI/i);
      expectRecap(container.textContent!);
      expect(container.innerHTML).not.toMatch(liveInvite);
      expect(container.innerHTML).not.toMatch(sharedBooth);
      expect(container).not.toHaveTextContent(/Business Hall,?\s*Aug(?:ust)?\.?\s*5\s*[–-]\s*6/i);
      expect(screen.queryByRole('list', { name: /booth hours/i })).not.toBeInTheDocument();
      expect(container).not.toHaveTextContent(
        /also at the booth|meet the teams behind|no party this year|very tired team|skip the line|draw a line|\b(?:shifts?|staffing|handoffs?|arsenal|keynote|giveaway)\b|open bar|free drinks|lu\.ma/i,
      );
      for (const selector of [
        'meta[property="og:description"]',
        'meta[name="twitter:description"]',
      ]) {
        const description = document.querySelector<HTMLMetaElement>(selector)!.content;
        expectRecap(description);
        expect(normalizedDates(description)).toContain(`Aug ${boothDates}, 2026`);
      }
    });

    it('connects visitors to the other recap and a current demo', () => {
      const { container } = render(<Page />);
      expect(screen.getByRole('link', { name: otherPage })).toHaveAttribute(
        'href',
        `/events/${otherSlug}/`,
      );
      for (const demo of screen.getAllByRole('link', { name: /request a demo/i })) {
        expect(demo).toHaveAttribute('href', '/contact/');
      }
      expect(container.querySelector('a[href*="lu.ma"]')).toBeNull();
      const invite = /rsvp|party|claim your spot|save your seat/i;
      expect(screen.queryByRole('link', { name: invite })).toBeNull();
      expect(screen.queryByRole('button', { name: invite })).toBeNull();
    });

    it('scrolls to the archived #find-us section from the recap link', () => {
      const scrollTo = vi.fn();
      vi.stubGlobal('scrollTo', scrollTo);
      vi.stubGlobal('matchMedia', undefined);
      render(<Page />);
      const link = screen.getByRole('link', { name: /event recap/i });
      expect(link).toHaveAttribute('href', '#find-us');
      const target = document.getElementById('find-us')!;
      vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 400, 100, 50));
      fireEvent.click(link);
      expect(scrollTo).toHaveBeenCalledWith({ top: 320, behavior: 'smooth' });
    });
  },
);

it('keeps the DEF CON 33 party separate from the 2026 booth', () => {
  expect(getEventBySlug('defcon-2025')).toMatchObject({
    type: 'party',
    registrationUrl: expect.stringMatching(/^https:/),
  });
});

it('points readers of the DEF CON demo to the repository and red team docs', () => {
  const { container } = render(<DefCon />);
  expect(container).toHaveTextContent(/Agency/);
  expect(container).toHaveTextContent(/Daybreak brings together OpenAI's cyber-defense work/i);
  expect(container).toHaveTextContent(/Codex Security/i);
  expect(container).not.toHaveTextContent(
    /three adjacent efforts|not a hierarchy|Daybreak umbrella/i,
  );
  expect(container).toHaveTextContent(/Promptfoo tests deployed agents/i);
  expect(screen.getByRole('link', { name: 'Run the demo yourself' })).toHaveAttribute(
    'href',
    'https://github.com/promptfoo/promptfoo',
  );
  expect(screen.getByRole('link', { name: 'Read the red team docs' })).toHaveAttribute(
    'href',
    '/docs/red-team/',
  );
});

it('keeps the retired Vegas booth promotion out of the sitewide announcement', async () => {
  const { default: config } = await import('../../../docusaurus.config');
  const announcement = config.themeConfig?.announcementBar as { content: string } | undefined;
  expect(announcement?.content ?? '').not.toMatch(
    /(?:blackhat|defcon)-2026|#2967|#1412|meet promptfoo at the openai booths/i,
  );
});
