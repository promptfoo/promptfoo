import { useEffect } from 'react';

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@app/components/ui/select';
import { evaluationMetadataLabel, MODEL_FILTER_FIELDS } from '@promptfoo/util/evaluationIdentity';
import { useTableStore } from '../store';

/** Shortcuts edit the same conditions as the rows below, including their AND/OR logic. */
export default function ModelFilters() {
  const {
    evalId,
    filters,
    addFilter,
    updateFilter,
    removeFilter,
    metadataValues,
    metadataValuesLoading,
    metadataValuesError,
    fetchMetadataValues,
  } = useTableStore();

  useEffect(() => {
    if (evalId) {
      for (const key of MODEL_FILTER_FIELDS) {
        if (!(key in metadataValues) && !metadataValuesLoading[key] && !metadataValuesError[key]) {
          fetchMetadataValues(evalId, key);
        }
      }
    }
  }, [evalId, metadataValues, metadataValuesLoading, metadataValuesError, fetchMetadataValues]);

  return (
    <div
      role="group"
      aria-label="Model filters"
      className="grid grid-cols-2 gap-2 border-b border-border pb-3 sm:grid-cols-5"
    >
      {MODEL_FILTER_FIELDS.map((key) => {
        const label = evaluationMetadataLabel(key);
        const matches = Object.values(filters.values).filter(
          (filter) =>
            filter.type === 'metadata' && filter.field === key && filter.operator === 'equals',
        );
        const current = matches[0];
        const options = Array.from(
          new Set([
            ...(metadataValues[key] ?? []),
            ...matches.map((filter) => filter.value).filter(Boolean),
          ]),
        );
        return (
          <div key={key} className="min-w-0 space-y-1">
            <span className="text-xs font-medium text-muted-foreground">{label}</span>
            <Select
              value={current?.value ? `value:${current.value}` : '__all__'}
              onValueChange={(value) => {
                if (value === '__all__') {
                  matches.forEach((filter) => removeFilter(filter.id));
                } else if (current) {
                  updateFilter({ ...current, value: value.slice(6) });
                } else {
                  const empty = Object.values(filters.values).find(
                    (filter) => filter.type === 'metadata' && !filter.field && !filter.value,
                  );
                  const condition = {
                    type: 'metadata' as const,
                    field: key,
                    operator: 'equals' as const,
                    value: value.slice(6),
                  };
                  if (empty) {
                    updateFilter({ ...empty, ...condition });
                  } else {
                    addFilter(condition);
                  }
                }
              }}
            >
              <SelectTrigger aria-label={label} className="h-8 w-full min-w-0">
                <SelectValue placeholder="All" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__all__">All</SelectItem>
                {options.map((value) => (
                  <SelectItem key={value} value={`value:${value}`}>
                    {value}
                  </SelectItem>
                ))}
                {metadataValuesLoading[key] && (
                  <p className="px-2 py-1 text-xs text-muted-foreground">Loading values...</p>
                )}
                {metadataValuesError[key] && (
                  <p className="px-2 py-1 text-xs text-destructive">Could not load values</p>
                )}
              </SelectContent>
            </Select>
          </div>
        );
      })}
    </div>
  );
}
