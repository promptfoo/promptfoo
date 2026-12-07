import React from 'react';
import { renderToString } from 'react-dom/server';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const blackHatClose = Date.parse('2026-08-06T16:00:00-07:00');
const defConClose = Date.parse('2026-08-09T16:00:00-07:00');
const blackHat = 'Promptfoo at Black Hat USA 2026';
const defCon = 'Promptfoo at DEF CON 34';

async function loadPage(now: number) {
  vi.setSystemTime(now);
  vi.resetModules();
  return (await import('./index')).default;
}

function upcoming(count: number) {
  return screen.getByRole('button', { name: new RegExp(`^Upcoming\\s*${count}$`, 'i') });
}

function upcomingCount() {
  const button = screen.getByRole('button', { name: /^Upcoming\s*\d+$/i });
  return Number(button.textContent?.match(/\d+/)?.[0]);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('__SITE_BUILD_TIMESTAMP__', new Date(blackHatClose).toISOString());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('updates the featured event and filtered cards at both closing instants without a reload', async () => {
  const Page = await loadPage(blackHatClose - 1000);
  render(<Page />);
  const initialAllYearsCount = upcomingCount();
  fireEvent.click(screen.getByRole('button', { name: '2025' }));
  const cards = screen.getAllByRole('heading', { level: 3 }).length;
  expect(screen.getByRole('button', { name: 'All ' + cards })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Past ' + cards })).toBeInTheDocument();
  expect(upcoming(0)).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: 'Black Hat 2026' })).not.toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'SecTor 2025' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '2026' }));
  expect(screen.queryByRole('heading', { name: 'SecTor 2025' })).not.toBeInTheDocument();
  const initial2026Count = upcomingCount();
  expect(initial2026Count).toBeGreaterThanOrEqual(2);
  fireEvent.click(upcoming(initial2026Count));
  expect(screen.getByText('Upcoming Event')).toBeVisible();
  act(() => vi.advanceTimersByTime(1000));
  expect(upcoming(initial2026Count)).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: blackHat })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Black Hat 2026' })).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '2025' }));
  expect(screen.getByText('No events found matching your filters.')).toBeInTheDocument();
  act(() => vi.advanceTimersByTime(1));
  expect(upcoming(0)).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: defCon })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'All Years' }));
  expect(upcoming(initialAllYearsCount - 1)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '2026' }));
  expect(upcoming(initial2026Count - 1)).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: defCon })).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: 'Black Hat 2026' })).not.toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'DEF CON 34' })).toBeInTheDocument();

  act(() => vi.advanceTimersByTime(defConClose - Date.now()));
  expect(upcoming(initial2026Count - 1)).toBeInTheDocument();
  act(() => vi.advanceTimersByTime(1));
  expect(upcoming(initial2026Count - 2)).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: defCon })).not.toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: 'DEF CON 34' })).not.toBeInTheDocument();

  const { events } = await import('../../data/events');
  const lastClose = Math.max(...events.map(({ endDate }) => Date.parse(endDate)));
  act(() => vi.advanceTimersByTime(lastClose + 1 - Date.now()));
  expect(screen.queryByText('Upcoming Event')).not.toBeInTheDocument();
});

it('hydrates the build’s featured event and then refreshes it for the visitor', async () => {
  const ServerPage = await loadPage(blackHatClose);
  const container = document.createElement('div');
  container.innerHTML = renderToString(<ServerPage />);
  document.body.appendChild(container);
  expect(screen.getByRole('heading', { name: blackHat })).toBeInTheDocument();

  const ClientPage = await loadPage(blackHatClose + 1);
  const onRecoverableError = vi.fn();
  render(<ClientPage />, { container, hydrate: true, onRecoverableError });
  expect(onRecoverableError).not.toHaveBeenCalled();
  expect(screen.getByRole('heading', { name: defCon })).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: blackHat })).not.toBeInTheDocument();
});
