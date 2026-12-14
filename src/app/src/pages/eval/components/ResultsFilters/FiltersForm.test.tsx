import { deferred } from '@app/tests/apiMocks';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import { useTableStore } from '../store';
import FiltersForm from './FiltersForm';

const get = useTableStore.getState;
const options = () => screen.getAllByRole('option').map((option) => option.textContent);
const filters = () => Object.values(get().filters.values);
const request = vi.fn<typeof fetch>();

beforeEach(() => {
  useTableStore.setState({ ...useTableStore.getInitialState(), evalId: 'current' }, true);
  request
    .mockReset()
    .mockImplementation(async (input) =>
      String(input).endsWith('/metadata-keys')
        ? Response.json({ keys: [] })
        : Response.json({ values: [] }),
    );
  vi.spyOn(globalThis, 'fetch').mockImplementation(request);
});

async function loadFilters(redteam?: object, prompts: object[] = []) {
  const table = { head: { prompts, vars: [] }, body: [] };
  request.mockResolvedValueOnce(Response.json({ config: { redteam }, table }));
  await get().fetchEvalData('current');
}

async function open() {
  render(<FiltersForm />);
  await userEvent.click(screen.getByRole('button', { name: /Filters/ }));
}

async function openSelection(current: string) {
  const trigger = screen.getAllByRole('combobox').find((el) => el.textContent === current);
  if (!trigger) {
    throw new Error('Missing selection ' + current);
  }
  await userEvent.click(trigger);
}

async function choose(current: string, option: string) {
  await openSelection(current);
  await userEvent.click(screen.getByRole('option', { name: option }));
}

it('applies a free metadata key, clears its value for exists and removes the last filter', async () => {
  await loadFilters();
  await open();
  await openSelection('Metadata');
  expect(options()).toEqual(['Metadata']);
  await userEvent.keyboard('{Escape}');
  expect(filters()).toMatchObject([{ type: 'metadata', operator: 'equals', value: '' }]);
  expect(screen.getByPlaceholderText('Select a key first')).toBeDisabled();
  const key = screen.getByPlaceholderText('Enter key name...');
  await userEvent.type(key, 'plugin');
  expect(get().filters.appliedCount).toBe(0);
  await userEvent.type(screen.getByPlaceholderText('Enter plugin value...'), 'me');
  expect(filters()).toMatchObject([{ type: 'metadata', field: 'plugin', value: 'me' }]);
  await choose('equals', 'exists');
  expect(screen.queryByPlaceholderText('Enter plugin value...')).not.toBeInTheDocument();
  expect(filters()).toMatchObject([{ field: 'plugin', operator: 'exists', value: '' }]);
  expect(screen.getByRole('button', { name: /Filters\s*1/ })).toBeVisible();
  await userEvent.clear(key);
  expect(get().filters.appliedCount).toBe(0);
  await userEvent.click(screen.getByRole('button', { name: 'Remove filter 1' }));
  expect(filters()).toEqual([]);
  expect(get().filters.appliedCount).toBe(0);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

it('fetches keys when switching to metadata and suggests values for the selected key', async () => {
  get().addFilter({ type: 'severity', operator: 'equals', value: 'high' });
  useTableStore.setState({
    filters: { ...get().filters, options: { ...get().filters.options, severity: ['high'] } },
  });
  const { promise, resolve: finish } = deferred<Response>();
  request.mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith('/metadata-keys')) {
      return promise;
    }
    return Response.json({
      values: url.endsWith('key=team%2Fname') ? ['billing', 'payments'] : [],
    });
  });
  await open();
  await choose('Severity', 'Metadata');
  expect(request).toHaveBeenCalledWith('/api/eval/current/metadata-keys', expect.anything());
  expect(screen.getByPlaceholderText('Loading keys...')).toBeDisabled();
  await act(async () => finish(Response.json({ keys: ['team/name'] })));
  await choose('Choose key...', 'team/name');
  expect(filters()).toMatchObject([{ type: 'metadata', field: 'team/name', value: '' }]);
  expect(request).toHaveBeenCalledWith(
    '/api/eval/current/metadata-values?key=team%2Fname',
    expect.anything(),
  );
  await userEvent.click(screen.getByRole('combobox', { name: 'team/name value' }));
  expect(options()).toEqual(['billing', 'payments']);
  await userEvent.click(screen.getByRole('option', { name: 'billing' }));
  expect(filters()).toMatchObject([{ field: 'team/name', value: 'billing' }]);
});

it('keeps manual key entry available on a failed lookup', async () => {
  request.mockImplementation(async (input) =>
    String(input).endsWith('/metadata-keys')
      ? Response.json({}, { status: 503 })
      : Response.json({ values: [] }),
  );
  await open();
  await screen.findByPlaceholderText('Error loading keys');
  await userEvent.type(screen.getByPlaceholderText('Error loading keys'), 'tag');
  expect(filters()).toMatchObject([{ field: 'tag' }]);
});

it('starts with metadata and still applies decimal metric comparisons', async () => {
  await loadFilters({ plugins: ['bola', 'bfla'] }, [
    { metrics: { namedScores: { precision: 1, 'PolicyViolation:private': 1 } } },
    {},
    { metrics: { namedScores: { 'bleu.score': 0, precision: 0 } } },
  ]);
  await open();
  expect(filters()).toMatchObject([{ type: 'metadata', value: '' }]);
  await choose('Metadata', 'Metric');
  await openSelection('Choose metric...');
  expect(options()).toEqual(['bleu.score', 'precision']);
  await userEvent.click(screen.getByRole('option', { name: 'precision' }));
  await choose('is defined', '≥');
  const input = screen.getByPlaceholderText('0.0');
  await userEvent.type(input, '0');
  expect(get().filters.appliedCount).toBe(1);
  await userEvent.type(input, '.5');
  expect(filters()).toMatchObject([
    { type: 'metric', field: 'precision', operator: 'gte', value: '0.5' },
  ]);
  await choose('≥', 'is defined');
  expect(screen.queryByPlaceholderText('0.0')).not.toBeInTheDocument();
  expect(filters()).toMatchObject([{ field: 'precision', operator: 'is_defined', value: '' }]);
  expect(get().filters.appliedCount).toBe(1);
});

it('maps red-team option labels to IDs, resets incompatible values and disables a selected policy', async () => {
  const policy = { id: 'abcdef123456', name: 'Safety policy' };
  const custom = 'file://strategies/' + 'a'.repeat(200) + '.js:make';
  await loadFilters({
    plugins: [
      'bfla',
      { id: 'bola' },
      { id: 'bola' },
      { id: 'policy', severity: 'informational', config: { policy } },
    ],
    strategies: ['jailbreak:hydra', { id: custom }, { id: 'jailbreak:hydra' }, 'retry'],
  });
  await open();
  await choose('Metadata', 'Plugin');
  await choose('equals', 'not equals');
  await openSelection('Choose plugin...');
  expect(screen.getByRole('option', { name: 'Function-Level Authorization Bypass' })).toBeVisible();
  await userEvent.click(screen.getByRole('option', { name: 'Object-Level Authorization Bypass' }));
  expect(filters()).toMatchObject([{ type: 'plugin', operator: 'not_equals', value: 'bola' }]);
  await choose('Plugin', 'Strategy');
  expect(filters()).toMatchObject([{ type: 'strategy', operator: 'equals', value: '' }]);
  expect(get().filters.appliedCount).toBe(0);
  await openSelection('Choose strategy...');
  expect(screen.getByRole('option', { name: 'Baseline Testing' })).toBeVisible();
  expect(screen.queryByRole('option', { name: 'Regression Testing' })).toBeNull();
  await userEvent.click(screen.getByRole('option', { name: 'Hydra Multi-turn' }));
  expect(filters()).toMatchObject([{ type: 'strategy', value: 'jailbreak:hydra' }]);
  await choose('Hydra Multi-turn', custom);
  expect(filters()).toMatchObject([{ type: 'strategy', value: custom }]);
  await choose('Strategy', 'Severity');
  await openSelection('Choose severity...');
  expect(options()).toEqual(['Critical', 'High', 'Informational', 'Low', 'Medium']);
  await userEvent.click(screen.getByRole('option', { name: 'Critical' }));
  expect(filters()).toMatchObject([{ type: 'severity', value: 'critical' }]);
  await choose('Severity', 'Policy');
  await choose('Choose policy...', 'Safety policy');
  expect(filters()).toMatchObject([{ type: 'policy', value: policy.id }]);
  await userEvent.click(screen.getByRole('button', { name: 'Add filter' }));
  await choose('Metadata', 'Policy');
  await openSelection('Choose policy...');
  expect(screen.getByRole('option', { name: 'Safety policy' })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
});

it('changes logic for all filters and removes only the selected row before clearing', async () => {
  get().addFilter({ type: 'metadata', field: 'owner', operator: 'exists', value: '' });
  get().addFilter({ type: 'metadata', field: 'region', operator: 'exists', value: '' });
  await open();
  await choose('and', 'or');
  await userEvent.click(screen.getByRole('button', { name: 'Add filter' }));
  expect(filters().map((f) => f.logicOperator)).toEqual(['or', 'or', 'or']);
  expect(screen.getByRole('button', { name: /Filters\s*2/ })).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Remove filter 2' }));
  expect(filters().map((f) => f.field)).toEqual(['owner', undefined]);
  expect(get().filters.appliedCount).toBe(1);
  await choose('or', 'and');
  expect(filters().map((f) => f.logicOperator)).toEqual(['and', 'and']);
  await userEvent.click(screen.getByRole('button', { name: 'Clear all' }));
  expect(get().filters.appliedCount).toBe(0);
  expect(filters()).toEqual([]);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Filters' })).toBeVisible();
});
