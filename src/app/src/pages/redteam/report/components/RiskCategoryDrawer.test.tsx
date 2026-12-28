import { mockWindowOpen } from '@app/tests/browserMocks';
import { renderWithProviders } from '@app/utils/testutils';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import RiskCategoryDrawer from './RiskCategoryDrawer';
import { expectLogFilter, renderWithLogs } from './testUtils';
import type { EvaluateResult, GradingResult } from '@promptfoo/types';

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
  const failures = [{ prompt: 'request', output: 'response', gradingResult }];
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

it('opens result details with images scoped to the report', async () => {
  const hash = 'b'.repeat(64);
  const messages = JSON.stringify([
    { role: 'assistant', contentType: 'image', content: 'promptfoo://blob/' + hash },
  ]);
  const result: Partial<EvaluateResult> = {
    prompt: { raw: 'attack', label: 'attack' },
    response: { output: 'reply' },
    metadata: { messages },
  };
  const failures = [{ prompt: 'attack', output: 'reply', result: result as EvaluateResult }];
  renderWithLogs(<RiskCategoryDrawer {...props} failures={failures} />);
  await userEvent.click(screen.getByRole('button', { name: 'Details' }));
  await userEvent.click(screen.getByRole('tab', { name: 'Messages' }));
  expect(screen.getByRole('img')).toHaveAttribute('src', '/api/blobs/' + hash + '?evalId=scan');
});
