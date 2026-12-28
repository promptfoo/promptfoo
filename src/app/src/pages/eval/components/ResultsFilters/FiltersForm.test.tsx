import { deferred } from '@app/tests/apiMocks';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import { useTableStore } from '../store';
import FiltersForm from './FiltersForm';

const get = useTableStore.getState;
const options = () => screen.getAllByRole('option').map((option) => option.textContent);
const filters = () => get().filters.values;
const request = vi.fn<typeof fetch>();

beforeEach(() => {
  useTableStore.setState({ ...useTableStore.getInitialState(), evalId: 'current' }, true);
  request.mockReset().mockImplementation(async () => Response.json({ values: [] }));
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
  await userEvent.clear(key);
  expect(get().filters.appliedCount).toBe(0);
  expect(screen.getByPlaceholderText('Select a key first')).toHaveValue('');
  await userEvent.type(key, 'owner');
  expect(get().filters.appliedCount).toBe(1);
  expect(screen.getByPlaceholderText('Enter owner value...')).toHaveValue('me');
  await choose('equals', 'exists');
  expect(screen.queryByPlaceholderText('Enter owner value...')).not.toBeInTheDocument();
  expect(filters()).toMatchObject([{ field: 'owner', operator: 'exists', value: '' }]);
  expect(screen.getByRole('button', { name: /Filters\s*1/ })).toBeVisible();
  await userEvent.clear(key);
  expect(get().filters.appliedCount).toBe(0);
  await userEvent.click(screen.getByRole('button', { name: '' }));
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
  request
    .mockReturnValueOnce(promise)
    .mockResolvedValueOnce(Response.json({ values: ['billing', 'payments'] }));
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
  const input = screen.getByPlaceholderText<HTMLInputElement>('Enter team/name value...');
  expect(Array.from(input.list!.options, (o) => o.value)).toEqual(['billing', 'payments']);
});

it('keeps current suggestions when a previous evaluation responds late', async () => {
  const { promise, resolve } = deferred<Response>();
  request.mockReturnValueOnce(promise);
  const previous = get().fetchMetadataValues('previous', 'owner');
  await loadFilters();
  request.mockResolvedValueOnce(Response.json({ values: ['current'] }));
  get().addFilter({ type: 'metadata', field: 'owner', operator: 'equals', value: '' });
  await open();
  await act(async () => {
    resolve(Response.json({ values: ['stale'] }));
    await previous;
  });
  const input = screen.getByPlaceholderText<HTMLInputElement>('Enter owner value...');
  expect(Array.from(input.list!.options, (o) => o.value)).toEqual(['current']);
});

it('retries a failed suggestion lookup on focus even for prototype keys', async () => {
  request.mockResolvedValueOnce(Response.json({}, { status: 503 }));
  get().addFilter({ type: 'metadata', field: 'constructor', operator: 'equals', value: '' });
  await open();
  const input = screen.getByPlaceholderText<HTMLInputElement>('Enter constructor value...');
  expect(input).toHaveClass('border-destructive');
  request.mockResolvedValueOnce(Response.json({ values: ['bob'] }));
  await userEvent.click(input);
  expect(Array.from(input.list!.options, (o) => o.value)).toEqual(['bob']);
  expect(input).not.toHaveClass('border-destructive');
});

it('keeps manual key entry available on a failed lookup', async () => {
  request.mockResolvedValueOnce(Response.json({}, { status: 503 }));
  await get().fetchMetadataKeys('current');
  await open();
  await userEvent.type(screen.getByPlaceholderText('Error loading keys'), 'tag');
  expect(filters()).toMatchObject([{ field: 'tag' }]);
});

it('starts with a metric when available and applies decimal comparisons', async () => {
  await loadFilters({ plugins: ['bola', 'bfla'] }, [
    { metrics: { namedScores: { precision: 1, 'PolicyViolation:private': 1 } } },
    {},
    { metrics: { namedScores: { 'bleu.score': 0, precision: 0 } } },
  ]);
  await open();
  expect(filters()).toMatchObject([{ type: 'metric', value: '' }]);
  request.mockClear();
  await openSelection('Choose metric...');
  expect(options()).toEqual(['bleu.score', 'precision']);
  await userEvent.click(screen.getByRole('option', { name: 'precision' }));
  const defaultInput = screen.getByPlaceholderText('0.0');
  await userEvent.type(defaultInput, '0.5');
  expect(filters()).toMatchObject([
    { type: 'metric', field: 'precision', operator: 'eq', value: '0.5' },
  ]);
  await userEvent.clear(defaultInput);
  await userEvent.click(screen.getAllByRole('combobox')[2]);
  await userEvent.click(screen.getByRole('option', { name: '≥' }));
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
  expect(request).not.toHaveBeenCalled();
  expect(get().filters.appliedCount).toBe(1);
});

it('does not carry a field or unsupported operator between metadata and metric filters', async () => {
  await loadFilters(undefined, [{ metrics: { namedScores: { precision: 1 } } }]);
  useTableStore.setState({ metadataKeys: ['owner'] });
  get().addFilter({ type: 'metadata', field: 'owner', operator: 'exists', value: '' });
  await open();
  request.mockClear();
  await choose('Metadata', 'Metric');
  expect(filters()).toMatchObject([{ operator: 'is_defined', field: undefined, value: '' }]);
  expect(get().filters.appliedCount).toBe(0);
  await choose('Choose metric...', 'precision');
  await choose('Metric', 'Metadata');
  expect(filters()).toMatchObject([{ operator: 'equals', field: undefined, value: '' }]);
  expect(screen.getByPlaceholderText('Select a key first')).toBeDisabled();
  expect(request).not.toHaveBeenCalled();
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
  await choose('Plugin', 'Policy');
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
  const operators = screen.getAllByRole('combobox').filter((el) => el.textContent === 'or');
  expect(operators[0]).toBeEnabled();
  expect(operators[1]).toBeDisabled();
  expect(screen.getByRole('button', { name: /Filters\s*2/ })).toBeVisible();
  // Each row ends in an unlabelled remove button.
  await userEvent.click(screen.getAllByRole('button', { name: '' })[1]);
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
