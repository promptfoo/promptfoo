/// <reference types="@vitest/browser/matchers" />

import '@app/index.css';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { renderTarget } from './testutils';

afterEach(cleanup);

it('keeps template actions on screen while reading the end of the Python example on a phone', async () => {
  await page.viewport(375, 600);
  renderTarget('langchain', { id: 'file://agent.py', config: {} });
  await page.getByRole('button', { name: 'Generate Template File' }).click();
  const dialog = page.getByRole('dialog');
  const template = dialog.getByText(/def call_api\(/);
  const download = dialog.getByRole('button', { name: /Download/ });
  const copy = dialog.getByRole('button', { name: 'Copy Template' });
  await expect.element(download).toBeInViewport();
  await expect.element(copy).toBeInViewport();
  const bounds = () => template.element().getBoundingClientRect();
  const start = bounds().top;
  template.element().scrollIntoView({ block: 'end' });
  await expect.poll(() => bounds().top).toBeLessThan(start);
  expect(bounds().bottom).toBeLessThanOrEqual(copy.element().getBoundingClientRect().top);
  await expect.element(copy).toBeInViewport();
  await expect.element(download).toBeInViewport();
});
