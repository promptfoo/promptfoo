import fs from 'node:fs';
import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';
import {
  events,
  formatEventDate,
  getEventsByYear,
  getEventYear,
  getFeaturedEvent,
  getPastEvents,
  getUpcomingEvents,
} from './events';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.resetModules();
});

it.each([
  ['2025-12-03T09:00:00-08:00', '2025-12-03T20:00:00-08:00', 'Dec 3, 2025'],
  ['2026-08-01T00:01:00+09:00', '2026-08-06T16:00:00+09:00', 'Aug 1-6, 2026'],
  ['2026-07-31T20:00:00-07:00', '2026-08-01T01:00:00-07:00', 'Jul 31 - Aug 1, 2026'],
])('displays the venue dates of an event starting %s', (start, end, label) => {
  for (const zone of ['America/Los_Angeles', 'Pacific/Kiritimati']) {
    vi.stubEnv('TZ', zone);
    expect(formatEventDate(start, end), zone).toBe(label);
  }
});

it('files New Year events under the local year at either offset', () => {
  vi.stubEnv('TZ', 'America/Los_Angeles');
  expect(getEventYear('2026-12-31T20:00:00-08:00')).toBe(2026);
  expect(getEventYear('2026-01-01T00:30:00+09:00')).toBe(2026);
  expect(getEventsByYear(2025).map((event) => event.id)).toContain('defcon-2025');
  expect(getEventsByYear(2026).map((event) => event.id)).not.toContain('defcon-2025');
});

it('sorts by start instant, with upcoming events first to last and past events last to first', () => {
  const earlier = {
    ...events[0],
    startDate: '2026-03-02T01:00:00+09:00',
    status: 'upcoming' as const,
  };
  const later = {
    ...events[1],
    startDate: '2026-03-01T16:00:00-08:00',
    status: 'upcoming' as const,
  };
  const old = { ...earlier, status: 'past' as const };
  const recent = { ...later, status: 'past' as const };
  const catalog = [old, later, earlier, recent];
  expect(getUpcomingEvents(catalog)).toEqual([earlier, later]);
  expect(getPastEvents(catalog)).toEqual([recent, old]);
  expect(getFeaturedEvent([old, recent])).toBeUndefined();
});

async function atBuildTime(timestamp: string) {
  vi.stubGlobal('__SITE_BUILD_TIMESTAMP__', timestamp);
  vi.resetModules();
  return import('./events');
}

it('derives each scheduled event’s build status from its own closing time', async () => {
  for (const { slug, startDate, endDate } of events) {
    // Some 2025 entries were first published as recaps.
    if (startDate >= '2026') {
      const at = await atBuildTime(endDate);
      expect(at.getEventBySlug(slug)?.status, slug).toBe('upcoming');
    }
    const after = await atBuildTime(new Date(Date.parse(endDate) + 1).toISOString());
    expect(after.getEventBySlug(slug)?.status, slug).toBe('past');
  }
});

it('uses the clock when the build timestamp is invalid', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse('2026-02-28T18:00:00-08:00'));
  const { getFeaturedEvent, getEventsAt } = await atBuildTime('invalid');
  expect(getFeaturedEvent()?.id).toBe('bsides-seattle-2026');
  expect(getFeaturedEvent(getEventsAt(Date.now() + 1))?.id).toBe('bsides-sf-2026');
  expect(getFeaturedEvent()?.id).toBe('bsides-seattle-2026');
});

it('keeps invitations and standing offers out of archived event descriptions', () => {
  const archived = getPastEvents();
  expect(archived.length).toBeGreaterThan(0);
  const invites =
    /\b(meet us at|join us at|stop by|we'll be back|see you at|register now|rsvp|coming (january|february|march|april|may|june))\b/i;
  const offers = /\b(free drinks|drinks on us|get a complimentary|free scan)\b/i;
  for (const event of archived) {
    const prose = `${event.description} ${event.fullDescription ?? ''}`;
    expect(prose, event.id).not.toMatch(invites);
    expect(prose, event.id).not.toMatch(offers);
  }
});

it('references existing artwork for the event cards and featured images', () => {
  const images = new Set(
    events
      .flatMap(({ cardImage, heroImage }) => [cardImage, heroImage])
      .filter((image) => image !== undefined),
  );
  expect(images.size).toBeGreaterThan(0);
  for (const image of images) {
    expect(fs.statSync(path.join(__dirname, '../../static', image)).isFile(), image).toBe(true);
  }
});
