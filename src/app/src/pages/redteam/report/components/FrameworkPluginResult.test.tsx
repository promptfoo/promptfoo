import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import FrameworkPluginResult from './FrameworkPluginResult';
import { expectLogFilter, renderWithLogs } from './testUtils';

const plugin = 'custom & + / "checks"';

function renderResult(
  type: 'passed' | 'failed' | 'untested',
  stats: { asr: number; total: number; failCount: number },
  id = plugin,
) {
  return renderWithLogs(
    <FrameworkPluginResult plugin={id} type={type} getPluginASR={() => stats} evalId="scan" />,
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
    expectLogFilter(router, 'plugin', plugin, mode, 'and');
  },
);

it('keeps an untested plugin on the report', async () => {
  const router = renderResult('untested', { asr: 0, failCount: 0, total: 0 });
  expect(screen.getByText('Not Tested')).toBeVisible();
  await userEvent.click(screen.getByText(plugin));
  expect(router.state.location.pathname).toBe('/');
});

it.each([
  ['harmful', 'promptfoo:redteam:harmful'],
  ['promptfoo:redteam:intent', 'intent'],
])('opens one exact filter for %s', async (id, value) => {
  const router = renderResult('failed', { asr: 100, total: 1, failCount: 1 }, id);
  const label = screen.getByLabelText('1/1 attacks successful');
  if (value === 'intent') {
    expect(label.closest('.border-l-red-500')).not.toBeNull();
  }
  await userEvent.click(screen.getByRole('button'));
  expectLogFilter(router, 'plugin', value, 'failures', 'and');
});
