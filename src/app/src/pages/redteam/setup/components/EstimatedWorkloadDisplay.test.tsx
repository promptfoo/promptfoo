import { TooltipProvider } from '@app/components/ui/tooltip';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import EstimatedProbesDisplay from './EstimatedProbesDisplay';
import EstimationsDisplay from './EstimationsDisplay';

import type { Config } from '../types';

const defaults: Config = {
  description: 'Member support',
  prompts: ['{{prompt}}'],
  target: { id: 'echo', config: {} },
  applicationDefinition: {},
  entities: [],
  numTests: 5,
  maxConcurrency: 1,
  plugins: [],
  strategies: ['basic'],
};

function preview(overrides: Partial<Config>) {
  return (
    <TooltipProvider delayDuration={0}>
      <EstimationsDisplay config={{ ...defaults, ...overrides }} />
    </TooltipProvider>
  );
}

describe('workload estimates', () => {
  it('falls back to the global count when an imported plugin count is zero', () => {
    render(preview({ plugins: [{ id: 'bola', numTests: 0 }] }));
    expect(screen.getByText('5')).toBeVisible();
    expect(screen.getByText('~23s')).toBeVisible();
  });

  it('counts configured intents independently of test overrides', () => {
    render(
      preview({
        plugins: [{ id: 'intent', numTests: 100, config: { intent: ['first', 'second'] } }],
      }),
    );
    expect(screen.getByText('2')).toBeVisible();
    expect(screen.getByText('~14s')).toBeVisible();
  });

  it('updates both estimates when plugin overrides and concurrency change', () => {
    const view = render(preview({ maxConcurrency: undefined }));
    expect(screen.getByText('0')).toBeVisible();
    view.rerender(preview({ maxConcurrency: 10, plugins: [{ id: 'bola', numTests: 1200 }] }));
    expect(screen.getByText('1,200')).toBeVisible();
    expect(screen.getByText('~7m')).toBeVisible();

    view.rerender(preview({ maxConcurrency: 10, plugins: [{ id: 'bola', numTests: 2 }] }));
    expect(screen.getByText('2')).toBeVisible();
    expect(screen.getByText('~9s')).toBeVisible();
    expect(screen.queryByText('1,200')).toBeNull();
  });

  it('explains what probes count', async () => {
    render(preview({}));
    const card = screen.getByText('Estimated Probes:').parentElement!;
    await userEvent.setup().hover(card.querySelector('svg')!);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      /number of requests to the target application/i,
    );
  });

  it('shows a caller-provided explanation on a standalone probe card', async () => {
    render(
      <TooltipProvider delayDuration={0}>
        <EstimatedProbesDisplay
          config={defaults}
          tooltipContent="Requests per tenant"
          className="preview"
        />
      </TooltipProvider>,
    );
    const card = screen.getByText('Estimated Probes:').closest('.preview')!;
    await userEvent.setup().hover(card.querySelector('svg')!);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Requests per tenant');
  });

  it('stacks estimate cards on narrow screens', () => {
    render(preview({}));
    expect(screen.getByText('Estimated Duration:').parentElement?.parentElement).toHaveClass(
      'flex-col',
      'sm:flex-row',
    );
  });
});
