import React from 'react';

import { cn } from '@app/lib/utils';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { EvalTableGroup, EvalTableGrouping } from '@promptfoo/types';

export const UNGROUPED_LABEL = 'Ungrouped';

export type GroupedTableItem<TRow> =
  | { type: 'group'; groupKey: string; value: string | null; group: EvalTableGroup | undefined }
  | { type: 'row'; row: TRow };

/** Stable key for a group value; `null` (ungrouped) cannot collide with a real value. */
export function getGroupKey(value: string | null): string {
  return value === null ? 'null' : `value:${value}`;
}

/**
 * Interleaves a group header before the first row of each group and drops rows of
 * collapsed groups. Rows must arrive in group order, as the table API returns them.
 * Returns plain rows when `grouping` does not describe these rows.
 */
export function buildGroupedTableItems<TRow extends { index: number }>(
  rows: TRow[],
  grouping: EvalTableGrouping | null,
  bodyLength: number,
  collapsedGroups: ReadonlySet<string>,
): GroupedTableItem<TRow>[] {
  if (!grouping || grouping.rowGroups.length !== bodyLength) {
    return rows.map((row) => ({ type: 'row', row }));
  }
  const groupsByKey = new Map(grouping.groups.map((group) => [getGroupKey(group.value), group]));
  const items: GroupedTableItem<TRow>[] = [];
  let previousKey: string | undefined;
  for (const row of rows) {
    const value = grouping.rowGroups[row.index] ?? null;
    const groupKey = getGroupKey(value);
    if (groupKey !== previousKey) {
      items.push({ type: 'group', groupKey, value, group: groupsByKey.get(groupKey) });
      previousKey = groupKey;
    }
    if (!collapsedGroups.has(groupKey)) {
      items.push({ type: 'row', row });
    }
  }
  return items;
}

/** Collapsed group keys; cleared when the grouping key changes. */
export function useCollapsedGroups(groupBy: string | null) {
  const [state, setState] = React.useState<{ groupBy: string | null; keys: Set<string> }>({
    groupBy,
    keys: new Set(),
  });
  const collapsedGroups = state.groupBy === groupBy ? state.keys : new Set<string>();
  const toggleGroup = React.useCallback(
    (groupKey: string) => {
      setState((prev) => {
        const keys = new Set(prev.groupBy === groupBy ? prev.keys : []);
        if (keys.has(groupKey)) {
          keys.delete(groupKey);
        } else {
          keys.add(groupKey);
        }
        return { groupBy, keys };
      });
    },
    [groupBy],
  );
  return { collapsedGroups, toggleGroup };
}

function formatPassRate({ pass, fail, error }: EvalTableGroup['prompts'][number]): string {
  const total = pass + fail + error;
  if (total === 0) {
    return '–';
  }
  return `${((pass / total) * 100).toFixed(1)}% (${pass}/${total})`;
}

export function ResultsTableGroupHeaderRow({
  value,
  group,
  groupBy,
  colSpan,
  collapsed,
  onToggle,
}: {
  value: string | null;
  group: EvalTableGroup | undefined;
  groupBy: string;
  colSpan: number;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const label = value ?? UNGROUPED_LABEL;
  const Icon = collapsed ? ChevronRight : ChevronDown;

  return (
    <tr className="results-table-group-header" data-testid="results-table-group-header">
      <td colSpan={colSpan} className="bg-muted/60 dark:bg-muted/40">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={!collapsed}
          aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${groupBy} group ${label}`}
          className="flex w-full cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 rounded-sm px-1 py-0.5 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className={cn('font-semibold', value === null && 'italic text-muted-foreground')}>
            {label}
          </span>
          {group && (
            <>
              <span className="text-muted-foreground">
                {group.testCount} {group.testCount === 1 ? 'test' : 'tests'}
              </span>
              {group.prompts.map((counts, promptIdx) => (
                <span
                  // Prompt order is fixed for an eval, so the index is a stable key.
                  key={promptIdx}
                  className="text-xs text-muted-foreground tabular-nums"
                  title={`${counts.pass} passed, ${counts.fail} failed, ${counts.error} errors`}
                >
                  Prompt {promptIdx + 1}: {formatPassRate(counts)}
                </span>
              ))}
            </>
          )}
        </button>
      </td>
    </tr>
  );
}
