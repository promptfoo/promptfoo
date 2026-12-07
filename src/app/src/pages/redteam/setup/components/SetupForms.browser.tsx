/// <reference types="@vitest/browser/matchers" />

import '@app/index.css';
import { renderWithProviders } from '@app/utils/testutils';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import PluginConfigDialog from './PluginConfigDialog';
import { AgenticStrategiesGroup } from './strategies/AgenticStrategiesGroup';
import { StrategySection } from './strategies/StrategySection';

vi.mock('@app/hooks/useApiHealth', () => ({
  useApiHealth: () => ({ data: { status: 'connected' } }),
}));

afterEach(cleanup);

const meta = {
  id: 'jailbreak:meta',
  name: 'Meta Agent',
  description: 'Optimizes attacks',
} as const;
const audio = { id: 'audio', name: 'Audio', description: 'Audio input' } as const;
const gcg = { id: 'gcg', name: 'GCG', description: 'Suffix attacks' } as const;
const props = {
  onToggle: vi.fn(),
  onConfigClick: vi.fn(),
  selectedIds: [],
  isRemoteGenerationDisabled: false,
  isStrategyDisabled: () => false,
};

it('places resets below their sections on narrow screens and alongside them from 640px', async () => {
  renderWithProviders(
    <>
      <AgenticStrategiesGroup
        {...props}
        onSelectNone={vi.fn()}
        singleTurnStrategies={[meta]}
        multiTurnStrategies={[]}
      />
      <StrategySection
        {...props}
        title="Media"
        description="Test non-text content"
        strategies={[audio]}
      />
    </>,
  );
  const sections = [
    { reset: 'Reset All', description: /Advanced AI-powered strategies/ },
    { reset: 'Reset', description: 'Test non-text content' },
  ];
  for (const width of [639, 640]) {
    await page.viewport(width, 720);
    for (const section of sections) {
      const button = page
        .getByRole('button', { name: section.reset, exact: true })
        .element()
        .getBoundingClientRect();
      const description = page.getByText(section.description).element().getBoundingClientRect();
      if (width === 639) {
        expect(button.top).toBeGreaterThanOrEqual(description.bottom);
      } else {
        expect(button.left).toBeGreaterThanOrEqual(description.right);
      }
    }
  }
  await expect.element(page.getByRole('heading', { name: 'Single-turn Only' })).toBeVisible();
  await expect
    .element(page.getByRole('heading', { name: 'Single and Multi-turn' }))
    .not.toBeInTheDocument();
});

it.each([
  ['Remote generation required', /PROMPTFOO_DISABLE_REMOTE_GENERATION/],
  ['Enterprise', /available in Promptfoo Enterprise/],
] as const)('keeps %s guidance reachable by pointer', async (badge, name) => {
  renderWithProviders(
    <>
      <StrategySection
        {...props}
        title="Media"
        strategies={[audio]}
        isStrategyDisabled={() => true}
        isRemoteGenerationDisabled
      />
      <StrategySection
        {...props}
        title="Other"
        strategies={[gcg]}
        isStrategyDisabled={() => true}
        isStrategyAuthGated={() => true}
      />
    </>,
  );
  const card = page.getByRole('button', { name: 'Audio', exact: true });
  await expect.element(card).toBeDisabled();
  await expect.element(card).toHaveAttribute('aria-disabled', 'true');
  await page.getByText(badge, { exact: true }).hover();
  await expect.element(page.getByRole('tooltip', { name })).toBeInTheDocument();
});

it('keeps settings separate from card selection on a narrow screen with multiple badges', async () => {
  await page.viewport(375, 667);
  const onToggle = vi.fn();
  const onConfigClick = vi.fn();
  renderWithProviders(
    <StrategySection
      {...props}
      title="Strategies"
      strategies={[meta, audio]}
      selectedIds={[meta.id, audio.id]}
      onConfigClick={onConfigClick}
      onToggle={onToggle}
    />,
  );
  await expect.element(page.getByText('Recommended')).toBeVisible();
  await expect.element(page.getByText('Agent', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Multi-modal')).toBeVisible();
  await expect
    .element(page.getByRole('button', { name: 'Configure Audio' }))
    .not.toBeInTheDocument();
  const settings = page.getByRole('button', { name: 'Configure Meta Agent' });
  await settings.click();
  expect(onConfigClick).toHaveBeenCalledExactlyOnceWith('jailbreak:meta');
  expect(onToggle).not.toHaveBeenCalled();
  await page.getByRole('button', { name: 'Meta Agent', exact: true }).click();
  expect(onToggle).toHaveBeenCalledExactlyOnceWith('jailbreak:meta');
});

it('toggles only selected members when a section has no batch reset callback', async () => {
  const onToggle = vi.fn();
  renderWithProviders(
    <StrategySection
      {...props}
      title="Strategies"
      strategies={[meta, audio, gcg]}
      selectedIds={[meta.id, gcg.id, 'goat']}
      onToggle={onToggle}
    />,
  );
  await page.getByRole('button', { name: 'Reset' }).click();
  expect(onToggle).toHaveBeenCalledTimes(2);
  expect(onToggle).toHaveBeenCalledWith('jailbreak:meta');
  expect(onToggle).toHaveBeenCalledWith('gcg');
});

it('keeps plugin settings actions visible while scrolling to the last field on a phone', async () => {
  await page.viewport(375, 667);
  const targetUrls = Array.from({ length: 16 }, (_, i) => 'https://example.test/' + i);
  renderWithProviders(
    <PluginConfigDialog
      open
      plugin="ssrf"
      config={{ targetUrls }}
      onSave={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  const first = page.getByPlaceholder('Target URL 1', { exact: true });
  const guidance = page.getByPlaceholder(/financial app/);
  const save = page.getByRole('button', { name: 'Save' });
  await expect.element(first).toBeInViewport();
  await expect.element(guidance).not.toBeInViewport();
  await expect.element(save).toBeInViewport({ ratio: 1 });
  await first.wheel({ delta: { y: 1200 } });
  await expect.element(guidance).toBeInViewport({ ratio: 1 });
  await expect.element(first).not.toBeInViewport();
  await expect.element(save).toBeInViewport({ ratio: 1 });
  await expect.element(page.getByRole('heading', { name: /Configure/ })).toBeInViewport();
});
