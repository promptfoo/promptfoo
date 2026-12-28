import { JSDOM } from 'jsdom';
import { expect, it, onTestFinished, vi } from 'vitest';
import { mockBrowserProperty, mockWindowLocation, restoreBrowserMocks } from './browserMocks';

it('restores the original descriptors after a spy and nested viewport overrides', () => {
  const target = {};
  const open = window.open;
  const width = Object.getOwnPropertyDescriptor(window, 'innerWidth');
  mockBrowserProperty(window, 'innerWidth', 320);
  mockBrowserProperty(window, 'innerWidth', 640);
  mockBrowserProperty(window, 'open', () => null);
  mockBrowserProperty(target, 'marker', true);
  vi.spyOn(window, 'open').mockReturnValue(null);
  vi.restoreAllMocks();
  restoreBrowserMocks();
  expect(window.open).toBe(open);
  expect(Object.getOwnPropertyDescriptor(window, 'innerWidth')).toEqual(width);
  expect(target).not.toHaveProperty('marker');
});

it('changes the URL through history and restores the original URL and state', () => {
  const { location, history } = window;
  const original = location.href;
  const state = history.state;
  mockWindowLocation('/reports');
  history.replaceState({ key: 'current' }, '');
  mockWindowLocation('?evalId=scan#overview');
  expect(() => mockWindowLocation('https://example.com/report')).toThrow();
  expect(window.location).toBe(location);
  expect(location.href).toBe(location.origin + '/reports?evalId=scan#overview');
  expect(history.state).toEqual({ key: 'current' });
  restoreBrowserMocks();
  expect(location.href).toBe(original);
  expect(history.state).toEqual(state);
});

it('copies iterable query parameters without reading their iterator getters twice', () => {
  const dom = new JSDOM('', { runScripts: 'outside-only' });
  onTestFinished(() => dom.window.close());
  const original = window.location.href;
  const entries = [
    ['evalId', 'scan & 1'],
    ['hash', 'missing'],
    ['tag', 'one'],
    ['tag', 'two'],
  ];
  let outerReads = 0;
  let pairReads = 0;
  Object.defineProperty(entries, Symbol.iterator, {
    get() {
      outerReads++;
      return outerReads === 1 ? Array.prototype[Symbol.iterator] : undefined;
    },
  });
  Object.defineProperty(entries[0], Symbol.iterator, {
    get() {
      pairReads++;
      return pairReads === 1 ? Array.prototype[Symbol.iterator] : undefined;
    },
  });

  // Vitest's window globals retain Node's URLSearchParams, so use an explicit browser realm.
  const params = new dom.window.URLSearchParams(entries);
  expect(outerReads).toBe(1);
  expect(pairReads).toBe(1);
  params.delete('hash');
  mockWindowLocation(`/reports?${params}`);
  expect(window.location.search).toBe('?evalId=scan+%26+1&tag=one&tag=two');
  expect(params.getAll('tag')).toEqual(['one', 'two']);
  restoreBrowserMocks();
  expect(window.location.href).toBe(original);
});

it('rejects malformed query parameter iterables', () => {
  const dom = new JSDOM('', { runScripts: 'outside-only' });
  onTestFinished(() => dom.window.close());
  const realm = dom.window;
  expect(() => new realm.URLSearchParams([['evalId']])).toThrow(
    expect.objectContaining({ name: 'TypeError' }),
  );
  expect(() => new realm.URLSearchParams([['evalId', 'scan', 'extra']])).toThrow(
    expect.objectContaining({ name: 'TypeError' }),
  );
  const nonIterable = Object.defineProperty({}, Symbol.iterator, { value: 1 });
  expect(() => new realm.URLSearchParams(nonIterable)).toThrow(realm.TypeError);
});
