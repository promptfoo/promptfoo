import { useCallback } from 'react';

import {
  deserializePolicyIdFromMetric,
  isPolicyMetric,
} from '@promptfoo/redteam/plugins/policy/utils';
import { useTableStore } from './store';

/**
 * Returns a callback providing a consistent interface for applying metric filters.
 * @returns A callback that applies a given metric as a filter.
 */
export function useApplyFilterFromMetric() {
  const { filters, addFilter } = useTableStore();

  /**
   * Applies a given metric as a filter.
   *
   * TODO:
   * The current filtering mechanism leaves at least the following edge cases unaddressed:
   * - Custom Policies w/ Strategies
   * Moreover, the row-level filter pills are not great (e.g. filtering on a Plugin will only display that Plugin's Metric).
   *
   * Ideally, metrics are applied as >=1 more filters i.e.:
   * - Non-redteam: Apply a metric filter
   * - Plugin/Strategy: Apply a plugin filter and a strategy filter
   * - Policy/Strategy: Apply a policy filter and a strategy filter
   *
   * This requires mapping metrics to plugins and strategies, which is presently non-trivial.
   */
  return useCallback(
    (value: string) => {
      const asPolicy = isPolicyMetric(value);
      // Let the store inherit the current operator; keep OR for the first metric.
      const logicOperator = filters.values.length > 0 ? undefined : ('or' as const);
      const filter = asPolicy
        ? {
            type: 'policy' as const,
            operator: 'equals' as const,
            value: deserializePolicyIdFromMetric(value),
            field: undefined,
            logicOperator,
          }
        : {
            type: 'metric' as const,
            operator: 'is_defined' as const,
            value: '',
            field: value,
            logicOperator,
          };

      // If this filter is already applied, do not re-apply it.
      if (
        filters.values.some(
          (f) =>
            f.type === filter.type &&
            f.value === filter.value &&
            f.operator === filter.operator &&
            f.field === filter.field,
        )
      ) {
        return;
      }

      addFilter(filter);
    },
    [addFilter, filters.values],
  );
}
