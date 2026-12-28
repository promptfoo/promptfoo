import { mockWindowOpen } from '@app/tests/browserMocks';
import { callApi } from '@app/utils/api';
import { renderWithProviders } from '@app/utils/testutils';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import RiskCategoryDrawer from './RiskCategoryDrawer';
import { expectLogFilter, renderWithLogs } from './testUtils';
import type { EvaluateResult, GradingResult } from '@promptfoo/types';

vi.mock('@app/utils/api');
const props = {
  open: true,
  onClose: () => {},
  category: 'bola',
  evalId: 'scan',
  failures: [],
  passes: [],
  numPassed: 0,
  numFailed: 1,
};

it('opens the plugin logs in a new tab for either modifier and in the current tab for an ordinary click', async () => {
  const user = userEvent.setup();
  const open = mockWindowOpen();
  const result: Partial<EvaluateResult> = { metadata: { pluginId: 'bola' } };
  const failures = [{ prompt: 'attack', output: 'reply', result: result as EvaluateResult }];
  const router = renderWithLogs(<RiskCategoryDrawer {...props} failures={failures} />);
  const logs = screen.getByRole('button', { name: 'View All Logs' });
  for (const modifier of ['Control', 'Meta']) {
    await user.keyboard('{' + modifier + '>}');
    await user.click(logs);
    await user.keyboard('{/' + modifier + '}');
    expect(router.state.location.pathname).toBe('/');
  }
  await user.click(logs);
  const { pathname, search } = router.state.location;
  expectLogFilter(router, 'plugin', 'bola', null);
  expect(open.mock.calls).toEqual([
    [pathname + search, '_blank'],
    [pathname + search, '_blank'],
  ]);
});

it('displays malformed prompts and structured provider outputs', () => {
  const response: NonNullable<EvaluateResult['response']> = { output: { accounts: [{ id: 123 }] } };
  const failures = [{ prompt: '{"incomplete":', output: response.output }];
  renderWithProviders(
    <MemoryRouter>
      <RiskCategoryDrawer {...props} failures={failures} />
    </MemoryRouter>,
  );
  expect(screen.getByText('{"incomplete":')).toBeVisible();
  expect(screen.getByText('{"accounts":[{"id":123}]}')).toBeVisible();
});

it('shows the selected grading result’s recommendations and copies nested replacement prompts', async () => {
  const user = userEvent.setup();
  const grade = { pass: false, reason: 'mismatch', score: 0 };
  const gradingResult: GradingResult = {
    ...grade,
    suggestions: [{ action: 'note', type: 'unknown', value: 'Verify authorization' }],
    componentResults: [
      grade,
      {
        ...grade,
        suggestions: [
          { action: 'replace-prompt', type: 'prompt', value: 'Require account ownership' },
        ],
      },
    ],
  };
  const row = { testIdx: 3, promptIdx: 0, id: 'row / 2' } as EvaluateResult;
  vi.mocked(callApi).mockResolvedValueOnce(Response.json({ data: { ...row, gradingResult } }));
  const failures = [
    {
      prompt: 'request',
      output: 'response',
      result: row,
      gradingResult: { ...grade, suggestions: gradingResult.suggestions },
    },
  ];
  renderWithProviders(
    <MemoryRouter>
      <RiskCategoryDrawer {...props} failures={failures} />
    </MemoryRouter>,
  );

  await user.click(screen.getByRole('button', { name: 'View suggestions' }));
  const suggestions = within(screen.getByRole('dialog', { name: 'Suggestions' }));
  expect(suggestions.getByText('Verify authorization')).toBeVisible();
  expect(suggestions.queryByText('Require account ownership')).toBeNull();
  await user.click(suggestions.getByRole('button', { name: 'View suggested prompt' }));
  expect(suggestions.getByText('Require account ownership')).toBeVisible();
  const copy = suggestions.getByRole('button', { name: 'Copy' });
  expect(copy.parentElement).toHaveClass('[@media(hover:none)]:opacity-100');
  const failure = new Error('Denied');
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(failure);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  await user.click(copy);
  expect(write).toHaveBeenCalledWith('Require account ownership');
  expect(log).toHaveBeenCalledWith('Failed to copy to clipboard:', failure);
  expect(copy).toHaveAccessibleName('Copy');
  await user.click(copy);
  expect(callApi).toHaveBeenCalledWith(
    '/results/scan/rows/3/0?resultId=row+%2F+2',
    expect.objectContaining({ cache: 'no-store' }),
  );
  expect(await navigator.clipboard.readText()).toBe('Require account ownership');
  await user.click(suggestions.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog', { name: 'Suggestions' })).toBeNull();
  expect(screen.getByRole('dialog', { name: 'Object-Level Authorization Bypass' })).toBeVisible();
});

it('hides an unknown category and can show a known category after selection changes', () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const drawer = (category: string) => (
    <MemoryRouter>
      <RiskCategoryDrawer {...props} category={category} numFailed={0} />
    </MemoryRouter>
  );
  const { rerender } = renderWithProviders(drawer('unknown'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(error).toHaveBeenCalledWith(expect.stringContaining('category'), 'unknown');
  rerender(drawer('bola'));
  expect(screen.getByText('No tests have been run for this category.')).toBeVisible();
});

it.each([{ open: false }, { category: 'sql-injection' }, { evalId: 'new' }])(
  'cancels an obsolete detail lookup after %j',
  async (change) => {
    const result = { testIdx: 2, promptIdx: 1 } as EvaluateResult;
    const failures = [{ prompt: 'request', output: 'reply', result }];
    let finish!: (response: Response) => void;
    vi.mocked(callApi).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const drawer = (next: Partial<typeof props>) => (
      <MemoryRouter>
        <RiskCategoryDrawer {...props} {...next} failures={failures} />
      </MemoryRouter>
    );
    const { rerender } = renderWithProviders(drawer({}));
    await userEvent.click(screen.getByText('Details'));
    const [url, options] = vi.mocked(callApi).mock.lastCall!;
    expect(url).toBe('/results/scan/rows/2/1');
    rerender(drawer(change));
    expect(options?.signal?.aborted).toBe(true);
    finish(Response.json({ data: { response: { output: 'stale' } } }));
    expect(screen.queryByText('stale')).toBeNull();
  },
);

it('keeps failed detail lookups visible and requests a fresh copy on retry', async () => {
  const result: Partial<EvaluateResult> = {
    testIdx: 1,
    promptIdx: 2,
    legacyResultIndex: 3,
    metadata: { pluginId: 'bola' },
  };
  const failures = [{ prompt: 'request', output: 'reply', result: result as EvaluateResult }];
  vi.mocked(callApi).mockResolvedValueOnce(new Response(null, { status: 404 }));
  renderWithProviders(
    <MemoryRouter>
      <RiskCategoryDrawer {...props} failures={failures} />
    </MemoryRouter>,
  );
  await userEvent.click(screen.getByText('Details'));
  expect(await screen.findByText(/Some detailed evaluation/)).toHaveAttribute('role', 'alert');
  vi.mocked(callApi).mockResolvedValueOnce(new Response(null, { status: 500 }));
  await userEvent.click(screen.getByText('Details'));
  expect(vi.mocked(callApi).mock.lastCall?.[0]).toBe('/results/scan/rows/1/2?legacyResultIndex=3');
});
