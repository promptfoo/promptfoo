/// <reference types="@vitest/browser/matchers" />

import '@app/index.css';
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import TestCaseDialog from './TestCaseDialog';

afterEach(cleanup);

it('stacks variable fields and keeps actions in view while scrolling a long case on mobile', async () => {
  await page.viewport(375, 667);
  const varsList = Array.from({ length: 12 }, (_, i) => `var${i}`);
  render(<TestCaseDialog open varsList={varsList} onAdd={vi.fn()} onCancel={vi.fn()} />);

  const save = page.getByRole('button', { name: 'Add Test Case' });
  const addAssertion = page.getByRole('button', { name: 'Add Assertion' });
  await expect.element(save).toBeInViewport({ ratio: 1 });
  await expect.element(addAssertion).not.toBeInViewport();
  const label = page.getByText('var0', { exact: true }).element();
  const field = page.getByRole('textbox', { name: 'var0' });
  expect(label.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    field.element().getBoundingClientRect().top,
  );

  await field.wheel({ delta: { y: 2000 } });
  await expect.element(addAssertion).toBeInViewport({ ratio: 1 });
  await expect.element(save).toBeInViewport({ ratio: 1 });
  await expect.element(page.getByRole('heading', { name: 'Add Test Case' })).toBeInViewport();

  await page.viewport(1024, 720);
  expect(label.getBoundingClientRect().right).toBeLessThanOrEqual(
    field.element().getBoundingClientRect().left,
  );
});
