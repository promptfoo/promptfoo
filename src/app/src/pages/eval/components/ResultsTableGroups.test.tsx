import type { ComponentProps } from 'react';

import { act, render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
  buildGroupedTableItems,
  getGroupKey,
  ResultsTableGroupHeaderRow,
  useCollapsedGroups,
} from './ResultsTableGroups';
import type { EvalTableGrouping } from '@promptfoo/types';

const grouping: EvalTableGrouping = {
  key: 'category',
  groups: [
    { value: 'cars', testCount: 2, prompts: [{ pass: 1, fail: 1, error: 0 }] },
    { value: 'travel', testCount: 1, prompts: [{ pass: 1, fail: 0, error: 0 }] },
    { value: null, testCount: 1, prompts: [{ pass: 0, fail: 0, error: 1 }] },
  ],
  rowGroups: ['cars', 'cars', 'travel', null],
};

const rows = [0, 1, 2, 3].map((index) => ({ index, id: `row-${index}` }));

function describeItems(items: ReturnType<typeof buildGroupedTableItems<(typeof rows)[number]>>) {
  return items.map((item) => (item.type === 'group' ? `[${item.value}]` : item.row.id));
}

describe('buildGroupedTableItems', () => {
  it('returns plain rows when there is no grouping', () => {
    expect(describeItems(buildGroupedTableItems(rows, null, 4, new Set()))).toEqual([
      'row-0',
      'row-1',
      'row-2',
      'row-3',
    ]);
  });

  it('inserts a header before the first row of each group', () => {
    const items = buildGroupedTableItems(rows, grouping, 4, new Set());
    expect(describeItems(items)).toEqual([
      '[cars]',
      'row-0',
      'row-1',
      '[travel]',
      'row-2',
      '[null]',
      'row-3',
    ]);
    expect(items[0]).toMatchObject({ type: 'group', group: grouping.groups[0] });
    expect(items[5]).toMatchObject({ type: 'group', group: grouping.groups[2] });
  });

  it('keeps headers but hides the rows of collapsed groups', () => {
    const collapsed = new Set([getGroupKey('cars'), getGroupKey(null)]);
    expect(describeItems(buildGroupedTableItems(rows, grouping, 4, collapsed))).toEqual([
      '[cars]',
      '[travel]',
      'row-2',
      '[null]',
    ]);
  });

  it('ignores grouping that does not describe the loaded rows', () => {
    expect(describeItems(buildGroupedTableItems(rows, grouping, 5, new Set()))).toEqual([
      'row-0',
      'row-1',
      'row-2',
      'row-3',
    ]);
  });

  it('does not confuse an "null" string value with ungrouped rows', () => {
    const items = buildGroupedTableItems(
      rows.slice(0, 2),
      { ...grouping, groups: [], rowGroups: ['null', null] },
      2,
      new Set(),
    );
    expect(describeItems(items)).toEqual(['[null]', 'row-0', '[null]', 'row-1']);
    expect(getGroupKey('null')).not.toBe(getGroupKey(null));
  });
});

describe('useCollapsedGroups', () => {
  it('toggles groups and clears them when the grouping key changes', () => {
    const { result, rerender } = renderHook(({ groupBy }) => useCollapsedGroups(groupBy), {
      initialProps: { groupBy: 'category' as string | null },
    });

    act(() => result.current.toggleGroup('value:cars'));
    expect(result.current.collapsedGroups.has('value:cars')).toBe(true);
    act(() => result.current.toggleGroup('value:cars'));
    expect(result.current.collapsedGroups.has('value:cars')).toBe(false);

    act(() => result.current.toggleGroup('value:cars'));
    rerender({ groupBy: 'tier' });
    expect(result.current.collapsedGroups.size).toBe(0);
  });
});

describe('ResultsTableGroupHeaderRow', () => {
  function renderHeader(props: Partial<ComponentProps<typeof ResultsTableGroupHeaderRow>>) {
    const onToggle = vi.fn();
    render(
      <table>
        <tbody>
          <ResultsTableGroupHeaderRow
            value="cars"
            group={grouping.groups[0]}
            groupBy="category"
            colSpan={5}
            collapsed={false}
            onToggle={onToggle}
            {...props}
          />
        </tbody>
      </table>,
    );
    return onToggle;
  }

  it('shows the group name, test count and per-prompt pass rate across the full width', () => {
    renderHeader({});
    expect(screen.getByText('cars')).toBeInTheDocument();
    expect(screen.getByText('2 tests')).toBeInTheDocument();
    expect(screen.getByText('Prompt 1: 50.0% (1/2)')).toBeInTheDocument();
    expect(screen.getByRole('cell')).toHaveAttribute('colspan', '5');
  });

  it('labels missing values as Ungrouped', () => {
    renderHeader({ value: null, group: grouping.groups[2] });
    expect(screen.getByText('Ungrouped')).toBeInTheDocument();
    expect(screen.getByText('1 test')).toBeInTheDocument();
    expect(screen.getByText('Prompt 1: 0.0% (0/1)')).toBeInTheDocument();
  });

  it('reports collapse state and toggles on click', async () => {
    const user = userEvent.setup();
    const onToggle = renderHeader({ collapsed: true });
    const button = screen.getByRole('button', { name: 'Expand category group cars' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    await user.click(button);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('renders a header without counts when the group summary is missing', () => {
    renderHeader({ group: undefined });
    expect(screen.getByText('cars')).toBeInTheDocument();
    expect(screen.queryByText(/tests?$/)).not.toBeInTheDocument();
  });
});
