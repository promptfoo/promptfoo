/// <reference types="@vitest/browser/matchers" />

import '@app/index.css';

import { renderWithProviders } from '@app/utils/testutils';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import HttpEndpointConfiguration from './HttpEndpointConfiguration';

function renderEndpoint() {
  renderWithProviders(
    <HttpEndpointConfiguration
      selectedTarget={{
        id: 'http',
        config: {
          method: 'POST',
          sessionSource: 'endpoint',
          session: { url: 'https://test.example/auth' },
          headers: { Authorization: 'Bearer ' + 'x'.repeat(128) },
        },
      }}
      updateCustomTarget={vi.fn()}
      bodyError={null}
      setBodyError={vi.fn()}
      urlError={null}
      setUrlError={vi.fn()}
    />,
  );
}

afterEach(cleanup);

it('keeps the raw request, URL and long header controls usable on a phone and inline on desktop', async () => {
  await page.viewport(320, 600);
  renderEndpoint();
  const name = screen.getByPlaceholderText('Name');
  const value = screen.getByPlaceholderText('Value');
  const controls = [
    [screen.getByText('Use Raw HTTP Request'), screen.getByRole('button', { name: 'Import' })],
    [
      screen.getByRole('combobox', { name: '' }),
      screen.getByPlaceholderText('https://example.com/api/chat'),
    ],
    [name, value],
    [screen.getByPlaceholderText('Header name'), screen.getByPlaceholderText('Header value')],
  ];
  for (const [first, second] of controls) {
    expect
      .soft(
        first.getBoundingClientRect().bottom,
        second.getAttribute('placeholder') || second.textContent || '',
      )
      .toBeLessThanOrEqual(second.getBoundingClientRect().top);
    expect(second.getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
  }
  await page.viewport(200, 600);
  expect(name.offsetWidth).toBeGreaterThanOrEqual(100);
  expect(value.offsetWidth).toBeGreaterThanOrEqual(120);

  await page.viewport(1024, 720);
  for (const [first, second] of controls) {
    expect(first.getBoundingClientRect().right).toBeLessThanOrEqual(
      second.getBoundingClientRect().left,
    );
    expect(second.getBoundingClientRect().top).toBeLessThan(first.getBoundingClientRect().bottom);
  }
});

it('keeps the advanced tabs in view across phone, tablet and desktop widths', async () => {
  renderEndpoint();
  const tabs = screen.getAllByRole('tab');
  for (const [width, rows] of [
    [375, 3],
    [768, 2],
    [1280, 1],
  ]) {
    await page.viewport(width, 720);
    const bounds = tabs.map((tab) => tab.getBoundingClientRect());
    expect(new Set(bounds.map((box) => box.top)).size).toBe(rows);
    for (const box of bounds) {
      expect(box.right).toBeLessThanOrEqual(width);
      expect(box.height).toBeGreaterThan(0);
    }
  }
});

it('keeps Generate reachable while scrolling to the optional response on a short screen', async () => {
  await page.viewport(375, 568);
  renderEndpoint();
  await userEvent.click(screen.getByRole('button', { name: 'Import' }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Auto-fill from Example' }));
  const generate = page.getByRole('button', { name: 'Generate' });
  const heading = page.getByRole('heading', { name: 'Generate HTTP Configuration' });
  const response = screen.getByText(/Example Response \(optional/);
  await expect.element(generate).toBeInViewport({ ratio: 1 });
  await expect.element(response).not.toBeInViewport();
  response.scrollIntoView({ block: 'center' });
  await expect.element(response).toBeInViewport({ ratio: 1 });
  await expect.element(heading).toBeInViewport({ ratio: 1 });
  await expect.element(generate).toBeInViewport({ ratio: 1 });
});
