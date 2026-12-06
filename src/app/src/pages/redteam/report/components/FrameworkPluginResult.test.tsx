import { renderWithProviders } from '@app/utils/testutils';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { expect, it } from 'vitest';
import FrameworkPluginResult from './FrameworkPluginResult';

const plugin = 'custom & + / "checks"';

function renderResult(
  type: 'passed' | 'failed' | 'untested',
  stats: { asr: number; total: number; failCount: number },
) {
  const router = createMemoryRouter([
    {
      path: '/',
      element: (
        <FrameworkPluginResult
          plugin={plugin}
          type={type}
          getPluginASR={() => stats}
          evalId="scan"
        />
      ),
    },
    { path: '/eval/:evalId', element: null },
  ]);
  renderWithProviders(<RouterProvider router={router} />);
  return router;
}

it.each([
  { type: 'failed', asr: 0, failCount: 0, mode: 'passes' },
  { type: 'passed', asr: 0.001, failCount: 1, mode: 'failures' },
] as const)(
  'opens $mode for a $type plugin with ASR $asr',
  async ({ type, asr, failCount, mode }) => {
    const router = renderResult(type, { asr, failCount, total: 100_000 });
    await userEvent.click(screen.getByText(plugin));
    const { pathname, search } = router.state.location;
    const params = new URLSearchParams(search);
    expect(pathname).toBe('/eval/scan');
    expect(params.get('mode')).toBe(mode);
    expect(JSON.parse(params.get('filter')!)).toEqual([
      { type: 'plugin', operator: 'equals', value: plugin },
    ]);
  },
);

it('keeps an untested plugin on the report', async () => {
  const router = renderResult('untested', { asr: 0, failCount: 0, total: 0 });
  expect(screen.getByText('Not Tested')).toBeVisible();
  await userEvent.click(screen.getByText(plugin));
  expect(router.state.location.pathname).toBe('/');
});
