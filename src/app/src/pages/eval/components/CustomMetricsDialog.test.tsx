import { renderWithProviders } from '@app/utils/testutils';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import CustomMetricsDialog from './CustomMetricsDialog';
import { useTableStore as store } from './store';
import type { EvaluateTable } from '@promptfoo/types';

beforeEach(() => store.setState(store.getInitialState(), true));
const filters = () => Object.values(store.getState().filters.values);
function show(...prompts: object[]) {
  const onClose = vi.fn();
  if (prompts.length) {
    store.setState({
      table: { head: { vars: [], prompts }, body: [] } as unknown as EvaluateTable,
    });
  }
  renderWithProviders(<CustomMetricsDialog open onClose={onClose} />);
  return onClose;
}
const cells = (name: string) =>
  within(screen.getByRole('row', { name: new RegExp('^' + name) }))
    .getAllByRole('cell')
    .map((cell) => cell.textContent)
    .slice(0, -1);

it.each([{ prompts: [] }, { prompts: [{ metrics: {} }] }])(
  'hides the metric table for absent data ($prompts)',
  ({ prompts }) => {
    show(...prompts);
    const dialog = screen.getByRole('dialog', { name: 'Custom Metrics' });
    expect(within(dialog).queryByRole('table')).not.toBeInTheDocument();
  },
);

it('shows one labeled prompt without summary columns and filters using the selected metric', async () => {
  const user = userEvent.setup();
  const onClose = show({
    provider: 'Assistant',
    label: 'Question',
    metrics: {
      namedScores: { safety: 0.125, quality: 0.5 },
      namedScoresCount: { safety: 1, quality: 1 },
    },
  });
  expect(screen.getByTitle('Assistant - Question')).toHaveTextContent('Prompt 1');
  expect(screen.queryByText('Summary')).not.toBeInTheDocument();
  expect(cells('safety')).toEqual(['safety', '12.50%', '0.125', '1']);
  await user.click(screen.getByRole('button', { name: 'Filter results by safety' }));
  expect(onClose).toHaveBeenCalledOnce();
  expect(filters()).toMatchObject([{ type: 'metric', field: 'safety', operator: 'is_defined' }]);
});

it('uses each prompt’s weight or legacy count and excludes missing scores and zero denominators from summary', () => {
  show(
    {
      provider: 'Shared',
      metrics: {
        namedScores: { quality: 1, legacy: 3 },
        namedScoresCount: { quality: 1, legacy: 4 },
        namedScoreWeights: { quality: 2 },
      },
    },
    {
      provider: 'Shared',
      metrics: {
        namedScores: { quality: 0, legacy: 1 },
        namedScoresCount: { quality: 4, legacy: 9 },
        namedScoreWeights: { legacy: 0 },
      },
    },
    { metrics: { namedScores: { other: 5 }, namedScoresCount: { quality: 2 } } },
    {},
  );
  expect(cells('quality')).toEqual([
    'quality',
    '50.00%',
    '1',
    '2',
    '0.00%',
    '0',
    '4',
    '0.00%',
    '0',
    '2',
    '0.00%',
    '0',
    '0',
    '25.00%',
    '50.00 pts',
  ]);
  expect(cells('legacy').slice(-2)).toEqual(['75.00%', '--']);
  expect(cells('other').slice(-2)).toEqual(['0.00%', '--']);
});

it('distinguishes column toggles for prompts sharing a provider', async () => {
  const user = userEvent.setup();
  const prompt = {
    provider: 'Shared',
    metrics: { namedScores: { quality: 1 }, namedScoresCount: { quality: 4 } },
  };
  show(prompt, prompt);
  expect(screen.getAllByText('Shared')).toHaveLength(2);
  await user.click(screen.getByRole('button', { name: /Columns/ }));
  const toggle = (name: string) => screen.getByRole('menuitemcheckbox', { name });
  expect(toggle('Prompt 1 - Shared - Pass')).toBeVisible();
  expect(toggle('Summary - Avg. Pass')).toBeVisible();
  await user.click(toggle('Prompt 2 - Shared - Count'));
  await user.keyboard('{Escape}');
  expect(cells('quality')).toEqual([
    'quality',
    '25.00%',
    '1',
    '4',
    '25.00%',
    '1',
    '25.00%',
    '0.00 pts',
  ]);
});

it('shows policy names when configured, preserving unknown metrics and filtering by the underlying id', async () => {
  const user = userEvent.setup();
  const policy = {
    id: '550e8400-e29b-41d4-a716-446655440000',
    name: 'Safety',
    text: 'Protect private data',
  };
  const metric = 'PolicyViolation:' + policy.id + '/retry';
  const missing = 'PolicyViolation:unknown/retry';
  store.setState({
    config: { redteam: { plugins: [{ id: 'policy', config: { policy } }], strategies: [] } },
  });
  const onClose = show({ metrics: { namedScores: { [metric]: 1, [missing]: 1 } } });
  expect(await screen.findByText('Policy/retry: Safety')).toBeVisible();
  expect(screen.getByText(missing)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Filter results by ' + metric }));
  expect(onClose).toHaveBeenCalledOnce();
  expect(filters()).toMatchObject([{ type: 'policy', operator: 'equals', value: policy.id }]);
});

it.each(['__proto__', 'constructor', 'toString'])(
  'uses only stored counts and scores for the grader %s',
  (metric) => {
    show(
      {
        metrics: {
          namedScores: { [metric]: 1 },
          namedScoresCount: { [metric]: 2 },
          namedScoreWeights: {},
        },
      },
      { metrics: { namedScores: {}, namedScoresCount: {} } },
    );
    expect(cells(metric).slice(1, 7)).toEqual(['50.00%', '1', '2', '0.00%', '0', '0']);
  },
);
