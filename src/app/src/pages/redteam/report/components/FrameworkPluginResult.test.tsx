import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import FrameworkPluginResult from './FrameworkPluginResult';
import { expectLogFilter, renderWithLogs } from './testUtils';

const plugin = 'custom & + / "checks"';

function renderResult(
  type: 'passed' | 'failed' | 'untested',
  stats: { asr: number; total: number; failCount: number },
) {
  return renderWithLogs(
    <FrameworkPluginResult plugin={plugin} type={type} getPluginASR={() => stats} evalId="scan" />,
  );
}

it.each([
  { type: 'failed', asr: 0, failCount: 0, mode: 'passes' },
  { type: 'passed', asr: 0.001, failCount: 1, mode: 'failures' },
] as const)(
  'opens $mode for a $type plugin with ASR $asr',
  async ({ type, asr, failCount, mode }) => {
    const router = renderResult(type, { asr, failCount, total: 100_000 });
    await userEvent.click(screen.getByText(plugin));
    expectLogFilter(router, 'plugin', plugin, mode);
  },
);

it('keeps an untested plugin on the report', async () => {
  const router = renderResult('untested', { asr: 0, failCount: 0, total: 0 });
  expect(screen.getByText('Not Tested')).toBeVisible();
  await userEvent.click(screen.getByText(plugin));
  expect(router.state.location.pathname).toBe('/');
});
