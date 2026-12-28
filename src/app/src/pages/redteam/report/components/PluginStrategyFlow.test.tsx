import { cloneElement } from 'react';

import { mockBrowserProperty } from '@app/tests/browserMocks';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import PluginStrategyFlow from './PluginStrategyFlow';
import type { EvaluateResult } from '@promptfoo/types';

// Supply dimensions for jsdom while exercising the real chart, nodes, links and tooltip.
vi.mock('recharts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('recharts')>()),
  ResponsiveContainer: ({
    children,
  }: {
    children: React.ReactElement<{ width: number; height: number }>;
  }) => cloneElement(children, { width: 500, height: 400 }),
}));

function attempt(pluginId: string | null, strategyId: string) {
  const result: Partial<EvaluateResult> = {
    metadata: { pluginId },
    testCase: { metadata: { strategyId } },
  };
  return {
    prompt: '',
    output: '',
    result: result as EvaluateResult,
  };
}

it('aggregates a shared strategy across plugins and distinguishes defended from vulnerable attempts', async () => {
  mockBrowserProperty(SVGElement.prototype, 'getComputedTextLength', () => 100);
  const repeated = attempt('sql-injection', 'alpha');
  const { container } = render(
    <PluginStrategyFlow
      failuresByPlugin={[repeated, repeated, attempt('other', 'beta')]}
      passesByPlugin={[repeated, attempt('other', 'alpha'), attempt('other', 'basic')]}
    />,
  );
  for (const name of [
    'SQL Injection (3)',
    'other (2)',
    'alpha (4)',
    'beta (1)',
    'Defended (2)',
    'Vulnerable (3)',
  ]) {
    expect(screen.getByText(name)).toBeInTheDocument();
  }
  await userEvent.setup().hover(container.querySelector('svg path')!);
  expect(await screen.findByText(/: 3 tests/)).toHaveTextContent(
    /sql[- ]injection.*alpha: 3 tests/i,
  );
});

it('keeps a strategy named __proto__ in the chart', () => {
  mockBrowserProperty(SVGElement.prototype, 'getComputedTextLength', () => 100);
  const test = attempt('sql-injection', '__proto__');
  render(<PluginStrategyFlow failuresByPlugin={[test]} passesByPlugin={[test]} />);
  expect(screen.getByText('__proto__ (2)')).toBeVisible();
  expect(screen.getByText('Vulnerable (1)')).toBeVisible();
});

it('shows no chart when no attempt has both a plugin and a non-basic strategy', () => {
  render(
    <PluginStrategyFlow
      failuresByPlugin={[attempt(null, 'custom')]}
      passesByPlugin={[attempt('sql-injection', 'basic')]}
    />,
  );
  expect(screen.getByText('No data available to display the strategy flow.')).toBeVisible();
});
