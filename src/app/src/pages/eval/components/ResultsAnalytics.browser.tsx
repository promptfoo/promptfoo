/// <reference types="@vitest/browser/matchers" />

import '@app/index.css';

import { renderWithProviders } from '@app/utils/testutils';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import ChatMessages from './ChatMessages';
import CustomMetrics from './CustomMetrics';
import { MetadataPanel } from './MetadataPanel';
import { useTableStore as store } from './store';

beforeEach(() => store.setState(store.getInitialState(), true));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('filters when the padded edge of a metric chip is clicked', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ isEnabled: false }));
  renderWithProviders(<CustomMetrics lookup={{ quality: 1 }} />);
  const chip = page.getByTestId('metric-quality');
  const { height } = chip.element().getBoundingClientRect();
  await chip.click({ position: { x: 1, y: height / 2 } });
  expect(Object.values(store.getState().filters.values)).toMatchObject([
    { type: 'metric', field: 'quality' },
  ]);
});

it('wraps a long URL and a nested value without clipping actions on a phone', async () => {
  await page.viewport(360, 700);
  const metadata = {
    source: 'https://example.com/' + 'path'.repeat(48),
    nested: { item: 'details'.repeat(30) },
  };
  const noop = () => {};
  renderWithProviders(
    <MetadataPanel
      metadata={metadata}
      expandedMetadata={{}}
      isCopied={() => false}
      onCopy={noop}
      onApplyFilter={noop}
      onMetadataClick={noop}
    />,
  );
  const table = page.getByRole('table').element();
  expect(table.scrollWidth).toBeLessThanOrEqual(table.clientWidth + 1);
  for (const [name, text] of [
    ['source', metadata.source],
    ['nested', JSON.stringify(metadata.nested)],
  ]) {
    const value = page.getByRole('cell', { name: text }).element();
    expect(value.scrollWidth).toBeLessThanOrEqual(value.clientWidth + 1);
    await expect
      .element(page.getByRole('button', { name: 'Filter by ' + name }))
      .toBeInViewport({ ratio: 1 });
  }
});

it('fits media inside conversation bubbles on a phone and enlarges the image on desktop', async () => {
  await page.viewport(375, 700);
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const { container } = renderWithProviders(
    <ChatMessages
      messages={[
        { role: 'user', contentType: 'audio', content: 'YQ==' },
        { role: 'assistant', contentType: 'image', content: png },
        { role: 'assistant', contentType: 'video', content: 'Yg==' },
      ]}
    />,
  );
  const image = page.getByRole('img', { name: 'Assistant message image' }).element();
  expect(getComputedStyle(image).backgroundImage).toContain('data:image/png;base64,' + png);
  await new Promise(requestAnimationFrame);
  const phone = image.getBoundingClientRect();
  expect(phone.width).toBeGreaterThan(0);
  expect(container.querySelector('video')!.getBoundingClientRect().width).toBeGreaterThan(0);
  for (const media of [
    container.querySelector('audio')!,
    image,
    container.querySelector('video')!,
  ]) {
    const bounds = media.getBoundingClientRect();
    const bubble = media.closest('[role="alert"]')!.getBoundingClientRect();
    expect.soft(bounds.left).toBeGreaterThanOrEqual(bubble.left);
    expect.soft(bounds.right).toBeLessThanOrEqual(bubble.right);
    expect.soft(bubble.right).toBeLessThanOrEqual(window.innerWidth);
  }
  await page.viewport(1100, 700);
  const desktop = image.getBoundingClientRect();
  expect(desktop.width).toBeGreaterThan(phone.width);
  expect(desktop.width).toBeLessThanOrEqual(500);
  expect(desktop.height).toBeGreaterThan(phone.height);
});
