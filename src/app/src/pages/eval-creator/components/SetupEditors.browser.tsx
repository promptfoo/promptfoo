/// <reference types="@vitest/browser/matchers" />

import '@app/index.css';
import { TooltipProvider } from '@app/components/ui/tooltip';
import { ToastProvider } from '@app/contexts/ToastContext';
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import AddProviderDialog from './AddProviderDialog';
import ConfigureEnvButton from './ConfigureEnvButton';
import YamlEditor from './YamlEditor';

afterEach(cleanup);

it('keeps provider settings actions visible while scrolling to the last provider', async () => {
  await page.viewport(375, 667);
  render(<ConfigureEnvButton />);
  await page.getByRole('button', { name: 'API keys' }).click();
  const bedrock = page.getByRole('button', { name: 'Amazon Bedrock' });
  await bedrock.click();
  const last = page.getByRole('button', { name: 'Replicate' });
  const save = page.getByRole('button', { name: 'Save' });
  await expect.element(save).toBeInViewport({ ratio: 1 });
  await expect.element(last).not.toBeInViewport();
  await bedrock.wheel({ delta: { y: 1200 } });
  await expect.element(last).toBeInViewport({ ratio: 1 });
  await expect.element(save).toBeInViewport({ ratio: 1 });
  await expect.element(page.getByRole('heading', { name: 'Provider Settings' })).toBeInViewport();
});

it('places the unsaved indicator below YAML actions on a phone and alongside them on desktop', async () => {
  await page.viewport(375, 667);
  render(<YamlEditor />, { wrapper: ToastProvider });
  await page.getByRole('textbox', { name: 'YAML configuration editor' }).fill('description: draft');
  const download = page.getByRole('button', { name: 'Download YAML' }).element();
  const status = page.getByText(/Unsaved changes/).element();
  expect(status.getBoundingClientRect().top).toBeGreaterThanOrEqual(
    download.getBoundingClientRect().bottom,
  );
  await page.viewport(1024, 720);
  expect(status.getBoundingClientRect().left).toBeGreaterThanOrEqual(
    download.getBoundingClientRect().right,
  );
});

it('keeps provider actions on screen and opens the selected configuration at the top', async () => {
  await page.viewport(375, 667);
  render(<AddProviderDialog open onClose={() => {}} onSave={() => {}} />, {
    wrapper: TooltipProvider,
  });
  const cancel = page.getByRole('button', { name: 'Cancel' });
  const provider = page.getByRole('button', { name: /vLLM/ });
  await expect.element(cancel).toBeInViewport({ ratio: 1 });
  await expect.element(provider).not.toBeInViewport();
  const local = page.getByRole('button', { name: /Local Models/ });
  await local.click();
  await local.wheel({ delta: { y: 1200 } });
  await expect.element(provider).toBeInViewport({ ratio: 1 });
  await expect.element(cancel).toBeInViewport({ ratio: 1 });
  await provider.click();
  await expect
    .element(page.getByRole('textbox', { name: /Target ID/ }))
    .toBeInViewport({ ratio: 1 });
  await expect
    .element(page.getByRole('button', { name: 'Add Provider' }))
    .toBeInViewport({ ratio: 1 });
});
