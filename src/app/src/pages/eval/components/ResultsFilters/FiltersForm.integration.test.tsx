import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTableStore } from '../store';
import FiltersForm from './FiltersForm';

vi.mock('@app/utils/api', () => ({ callApi: vi.fn() }));

const initialState = useTableStore.getState();
const metadataValues = {
  modelFamily: ['GPT', 'Claude'],
  modelGeneration: ['GPT-6', 'GPT-6.1'],
  modelName: ['GPT-6 Luna', 'GPT-6.1 Terra'],
  reasoningEffort: ['low', 'high', 'ultra'],
  agentHarness: ['Codex', 'Claude Code'],
  source: ['archive', 'live'],
};

describe('model and metadata filters', () => {
  beforeEach(() => {
    vi.mocked(callApi).mockResolvedValue({
      ok: true,
      json: async () => ({ keys: Object.keys(metadataValues) }),
    } as Response);
    act(() =>
      useTableStore.setState({
        ...initialState,
        evalId: 'fixture',
        metadataKeys: [...Object.keys(metadataValues)],
        metadataValues,
      }),
    );
  });

  afterEach(() => {
    act(() => useTableStore.setState(initialState));
    vi.resetAllMocks();
  });

  async function open() {
    const user = userEvent.setup();
    render(<FiltersForm />);
    await user.click(screen.getByRole('button', { name: /Filters/ }));
    return user;
  }

  it('shows the five model fields first and defaults the condition to Metadata', async () => {
    await open();
    const bar = screen.getByRole('group', { name: 'Model filters' });
    expect(
      within(bar)
        .getAllByRole('combobox')
        .map((el) => el.getAttribute('aria-label')),
    ).toEqual([
      'Model family',
      'Model generation',
      'Model name',
      'Reasoning effort',
      'Agent harness',
    ]);
    expect(Object.values(useTableStore.getState().filters.values)[0].type).toBe('metadata');
  });

  it('changes and clears a model filter, retaining the full eval options', async () => {
    const user = await open();
    const family = screen.getByRole('combobox', { name: 'Model family' });
    await user.click(family);
    await user.click(screen.getByRole('option', { name: 'GPT' }));
    expect(Object.values(useTableStore.getState().filters.values)).toContainEqual(
      expect.objectContaining({ field: 'modelFamily', value: 'GPT' }),
    );
    expect(useTableStore.getState().filters.appliedCount).toBe(1);
    await user.click(family);
    expect(screen.getByRole('option', { name: 'Claude' })).toBeInTheDocument();
    await user.click(screen.getByRole('option', { name: 'Claude' }));
    expect(
      Object.values(useTableStore.getState().filters.values).filter(
        (f) => f.field === 'modelFamily',
      ),
    ).toHaveLength(1);
    await user.click(family);
    await user.click(screen.getByRole('option', { name: 'All' }));
    expect(useTableStore.getState().filters.appliedCount).toBe(0);
  });

  it.each(['equals', 'contains', 'not_contains'] as const)(
    'keeps all values while typing and reopening a %s filter',
    async (operator) => {
      act(() =>
        useTableStore
          .getState()
          .addFilter({ type: 'metadata', field: 'reasoningEffort', operator, value: 'high' }),
      );
      const user = await open();
      const input = screen.getByRole('combobox', { name: 'Reasoning effort value' });
      await user.click(input);
      expect(screen.getAllByRole('option')).toHaveLength(3);
      await user.clear(input);
      await user.type(input, 'custom');
      expect(screen.getByRole('option', { name: 'low' })).toBeInTheDocument();
      expect(screen.getByRole('option', { name: 'high' })).toBeInTheDocument();
      expect(screen.getByRole('option', { name: 'ultra' })).toBeInTheDocument();
      await user.keyboard('{Escape}');
      expect(input).toHaveValue('custom');
      await user.click(input);
      await user.click(screen.getByRole('option', { name: 'low' }));
      expect(Object.values(useTableStore.getState().filters.values)[0].value).toBe('low');
      await user.click(input);
      expect(screen.getAllByRole('option')).toHaveLength(3);
    },
  );

  it('clears the previous value when changing metadata fields and groups model keys first', async () => {
    act(() =>
      useTableStore
        .getState()
        .addFilter({ type: 'metadata', field: 'source', operator: 'equals', value: 'live' }),
    );
    const user = await open();
    const row = screen.getByRole('group', { name: 'Filter 1' });
    await user.click(within(row).getAllByRole('combobox')[1]);
    expect(
      screen
        .getAllByRole('option')
        .slice(0, 5)
        .map((el) => el.textContent),
    ).toEqual([
      'Model family',
      'Model generation',
      'Model name',
      'Reasoning effort',
      'Agent harness',
    ]);
    await user.click(screen.getByRole('option', { name: 'Model name' }));
    expect(Object.values(useTableStore.getState().filters.values)[0]).toMatchObject({
      field: 'modelName',
      value: '',
    });
  });
});

import { callApi } from '@app/utils/api';
