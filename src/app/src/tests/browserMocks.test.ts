import { expect, it, vi } from 'vitest';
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
