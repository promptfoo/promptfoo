import { useCallback, useEffect, useMemo, useState } from 'react';

import { Button } from '@app/components/ui/button';
import { Input } from '@app/components/ui/input';
import { NumberInput } from '@app/components/ui/number-input';
import { Popover, PopoverContent, PopoverTrigger } from '@app/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@app/components/ui/select';
import { Spinner } from '@app/components/ui/spinner';
import { cn } from '@app/lib/utils';
import { displayNameOverrides, severityDisplayNames } from '@promptfoo/redteam/constants/metadata';
import { formatPolicyIdentifierAsMetric } from '@promptfoo/redteam/plugins/policy/utils';
import { Plus, SlidersHorizontal, X } from 'lucide-react';
import { useDebounce } from 'use-debounce';
import { type ResultsFilter, useTableStore } from '../store';

const TYPE_LABELS: Record<ResultsFilter['type'], string> = {
  metric: 'Metric',
  metadata: 'Metadata',
  plugin: 'Plugin',
  strategy: 'Strategy',
  severity: 'Severity',
  policy: 'Policy',
};

const FILTER_TYPES = Object.keys(TYPE_LABELS) as ResultsFilter['type'][];

const OPERATOR_LABELS: Record<ResultsFilter['operator'], string> = {
  equals: 'equals',
  not_equals: 'not equals',
  contains: 'contains',
  not_contains: 'not contains',
  exists: 'exists',
  is_defined: 'is defined',
  eq: '=',
  neq: '≠',
  gt: '>',
  gte: '≥',
  lt: '<',
  lte: '≤',
};

function solelyHasEqualsOperator(type: ResultsFilter['type']): boolean {
  return ['strategy', 'severity', 'policy'].includes(type);
}

function operatorsFor(type: ResultsFilter['type']): ResultsFilter['operator'][] {
  if (type === 'metric') {
    return ['is_defined', 'eq', 'neq', 'gt', 'gte', 'lt', 'lte'];
  }
  if (type === 'plugin') {
    return ['equals', 'not_equals'];
  }
  if (solelyHasEqualsOperator(type)) {
    return ['equals'];
  }
  return ['equals', 'contains', 'not_contains', 'exists'];
}

function DebouncedInput({
  value,
  onChange,
  placeholder,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
}) {
  const [localValue, setLocalValue] = useState(value);
  const [debouncedValue] = useDebounce(localValue, 500);

  useEffect(() => {
    if (debouncedValue !== value) {
      onChange(debouncedValue);
    }
  }, [debouncedValue, value, onChange]);

  useEffect(() => {
    setLocalValue(value);
  }, [value]);

  return (
    <Input
      value={localValue}
      onChange={(e) => setLocalValue(e.target.value)}
      placeholder={placeholder}
      className={className}
    />
  );
}

function FilterRow({ filter, onRemove }: { filter: ResultsFilter; onRemove: () => void }) {
  const {
    filters,
    updateFilter,
    updateAllFilterLogicOperators,
    metadataKeys,
    currentMetadataKeysRequest,
    metadataKeysError,
    fetchMetadataKeys,
    evalId,
    metadataValues,
    fetchMetadataValues,
  } = useTableStore();

  const metadataKeysLoading = Boolean(currentMetadataKeysRequest);
  const metadataKey = filter.field ?? '';
  const metadataValueInput = metadataKey ? String(filter.value) : '';
  const suggestValues = filter.type === 'metadata' && filter.operator === 'equals';
  const suggestions = metadataValues.get(metadataKey);

  // Get already selected values for disabling duplicates
  const selectedValues = useMemo(() => {
    const otherFilters = filters.values.filter(
      (f) => f.id !== filter.id && f.type === filter.type && f.value,
    );
    return otherFilters.map((f) => f.value);
  }, [filters.values, filter.id, filter.type]);

  useEffect(() => {
    if (suggestValues && evalId && metadataKey && !suggestions) {
      fetchMetadataValues(evalId, metadataKey);
    }
  }, [suggestValues, evalId, metadataKey, suggestions, fetchMetadataValues]);

  function handleTypeChange(type: ResultsFilter['type']) {
    const operators = operatorsFor(type);
    const operator = operators.includes(filter.operator) ? filter.operator : operators[0];

    if (
      type === 'metadata' &&
      evalId &&
      !metadataKeysLoading &&
      (!metadataKeys || metadataKeys.length === 0)
    ) {
      fetchMetadataKeys(evalId);
    }

    updateFilter({ ...filter, type, operator, field: undefined, value: '' });
  }

  const handleFieldChange = useCallback(
    (field: string) => {
      updateFilter({ ...filter, field });
    },
    [filter, updateFilter],
  );

  const handleOperatorChange = useCallback(
    (operator: ResultsFilter['operator']) => {
      const updatedValue = operator === 'exists' || operator === 'is_defined' ? '' : filter.value;
      updateFilter({ ...filter, operator, value: updatedValue });
    },
    [filter, updateFilter],
  );

  const handleValueChange = useCallback(
    (value: string) => {
      updateFilter({ ...filter, value });
    },
    [filter, updateFilter],
  );

  const handleLogicOperatorChange = useCallback(
    (logicOperator: ResultsFilter['logicOperator']) => {
      if (filter.sortIndex === 1) {
        updateAllFilterLogicOperators(logicOperator);
      }
    },
    [filter.sortIndex, updateAllFilterLogicOperators],
  );

  const typeOptions = FILTER_TYPES.filter(
    (type) => type === 'metadata' || (filters.options[type]?.length ?? 0) > 0,
  );
  const operatorOptions = operatorsFor(filter.type);

  // Build value options for select types
  const valueOptions = useMemo(() => {
    if (filter.type === 'plugin' || solelyHasEqualsOperator(filter.type)) {
      return (filters.options[filter.type] ?? [])
        .map((optionValue) => {
          let displayName: string | null = null;
          if (filter.type === 'plugin' || filter.type === 'strategy') {
            displayName =
              displayNameOverrides[optionValue as keyof typeof displayNameOverrides] || null;
          }
          if (filter.type === 'severity') {
            displayName =
              severityDisplayNames[optionValue as keyof typeof severityDisplayNames] || null;
          }
          if (filter.type === 'policy') {
            const policyName = filters.policyIdToNameMap?.[optionValue];
            displayName = policyName ?? formatPolicyIdentifierAsMetric(optionValue);
          }
          return {
            value: optionValue,
            label: displayName ?? optionValue,
            sortValue: displayName ?? optionValue,
          };
        })
        .sort((a, b) => a.sortValue.localeCompare(b.sortValue));
    }
    return [];
  }, [filter.type, filters.options, filters.policyIdToNameMap]);

  const showValueInput = filter.operator !== 'exists' && filter.operator !== 'is_defined';

  // Get display name for current value (for select types)
  const currentValueLabel = useMemo(() => {
    const opt = valueOptions.find((o) => o.value === filter.value);
    return opt?.label || filter.value;
  }, [valueOptions, filter.value]);

  // Context-aware placeholders
  const valuePlaceholder = useMemo(() => {
    switch (filter.type) {
      case 'plugin':
        return 'Choose plugin...';
      case 'strategy':
        return 'Choose strategy...';
      case 'severity':
        return 'Choose severity...';
      case 'policy':
        return 'Choose policy...';
      case 'metric':
        return '0.0';
      case 'metadata':
        return metadataKey ? `Enter ${metadataKey} value...` : 'Select a key first';
      default:
        return 'Enter value...';
    }
  }, [filter.type, metadataKey]);

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {/* AND/OR selector (spacer for first filter only when multiple filters exist) */}
      {filter.sortIndex === 0 && filters.values.length > 1 ? (
        <span className="w-[70px] shrink-0" />
      ) : filter.sortIndex > 0 ? (
        <Select
          value={filters.values[1]?.logicOperator ?? filter.logicOperator ?? 'and'}
          onValueChange={(v) => handleLogicOperatorChange(v as ResultsFilter['logicOperator'])}
          disabled={filter.sortIndex > 1}
        >
          <SelectTrigger className="h-8 w-[70px] shrink-0">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="and">and</SelectItem>
            <SelectItem value="or">or</SelectItem>
          </SelectContent>
        </Select>
      ) : null}

      {/* Type selector */}
      <Select
        value={filter.type}
        onValueChange={(v) => handleTypeChange(v as ResultsFilter['type'])}
      >
        <SelectTrigger className="h-8 w-[110px] shrink-0">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {typeOptions.map((type) => (
            <SelectItem key={type} value={type}>
              {TYPE_LABELS[type]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      {/* Field selector for metadata */}
      {filter.type === 'metadata' &&
        (metadataKeysLoading ? (
          <div className="relative w-[140px]">
            <Input value="" placeholder="Loading keys..." disabled className="h-8 pr-8" />
            <Spinner className="size-3 absolute right-2 top-2.5" />
          </div>
        ) : metadataKeys && metadataKeys.length > 0 ? (
          <Select value={filter.field || ''} onValueChange={handleFieldChange}>
            <SelectTrigger className="h-8 w-[140px] shrink-0">
              <SelectValue placeholder="Choose key..." />
            </SelectTrigger>
            <SelectContent>
              {metadataKeys.map((key) => (
                <SelectItem key={key} value={key}>
                  {key}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <Input
            value={filter.field || ''}
            onChange={(e) => handleFieldChange(e.target.value)}
            placeholder={metadataKeysError ? 'Error loading keys' : 'Enter key name...'}
            className={cn('h-8 w-[140px]', metadataKeysError && 'border-destructive')}
          />
        ))}

      {/* Field selector for metric */}
      {filter.type === 'metric' && filters.options.metric.length > 0 && (
        <Select value={filter.field || ''} onValueChange={handleFieldChange}>
          <SelectTrigger className="h-8 w-[140px] shrink-0">
            <SelectValue placeholder="Choose metric..." />
          </SelectTrigger>
          <SelectContent>
            {filters.options.metric.map((metric) => (
              <SelectItem key={metric} value={metric}>
                {metric}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}

      {/* Operator selector */}
      <Select
        value={filter.operator}
        onValueChange={(v) => handleOperatorChange(v as ResultsFilter['operator'])}
      >
        <SelectTrigger className="h-8 w-[110px] shrink-0">
          <SelectValue placeholder="Operator..." />
        </SelectTrigger>
        <SelectContent>
          {operatorOptions.map((operator) => (
            <SelectItem key={operator} value={operator}>
              {OPERATOR_LABELS[operator]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      {/* Value input */}
      {showValueInput &&
        (filter.type === 'plugin' || solelyHasEqualsOperator(filter.type) ? (
          <Select value={String(filter.value)} onValueChange={handleValueChange}>
            <SelectTrigger className="h-8 flex-1 min-w-[150px]">
              <SelectValue placeholder={valuePlaceholder}>{currentValueLabel}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {valueOptions.map((opt) => (
                <SelectItem
                  key={opt.value}
                  value={opt.value}
                  disabled={selectedValues.includes(opt.value)}
                >
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : filter.type === 'metric' && operatorOptions.includes(filter.operator) ? (
          <NumberInput
            value={filter.value === '' ? undefined : Number(filter.value)}
            onChange={(v) => handleValueChange(v === undefined ? '' : String(v))}
            allowDecimals
            step={0.1}
            placeholder={valuePlaceholder}
            className="h-8 flex-1 min-w-[100px]"
          />
        ) : suggestValues ? (
          <div className="relative flex-1 min-w-[150px]">
            <Input
              list={`metadata-values-${filter.id}`}
              value={metadataValueInput}
              onChange={(e) => handleValueChange(e.target.value)}
              onFocus={() => {
                if (metadataKey && evalId) {
                  fetchMetadataValues(evalId, metadataKey);
                }
              }}
              placeholder={valuePlaceholder}
              disabled={!metadataKey || !evalId}
              className={cn('h-8', suggestions?.status === 'error' && 'border-destructive')}
            />
            {suggestions?.status === 'loading' && (
              <Spinner className="size-3 absolute right-2 top-2.5" />
            )}
            <datalist id={`metadata-values-${filter.id}`}>
              {suggestions?.status === 'ready' &&
                suggestions.values.map((option) => <option key={option} value={option} />)}
            </datalist>
          </div>
        ) : (
          <DebouncedInput
            key={filter.type}
            value={String(filter.value)}
            onChange={handleValueChange}
            placeholder={valuePlaceholder}
            className="h-8 flex-1 min-w-[150px]"
          />
        ))}

      {/* Remove button */}
      <Button
        variant="ghost"
        size="sm"
        onClick={onRemove}
        className="size-8 p-0 shrink-0 text-muted-foreground hover:text-destructive"
      >
        <X className="size-4" />
      </Button>
    </div>
  );
}

export default function FiltersForm() {
  const [open, setOpen] = useState(false);
  const { filters, addFilter, removeFilter, resetFilters } = useTableStore();

  const handleAddFilter = useCallback(() => {
    let defaultType: ResultsFilter['type'] = 'metadata';
    if (filters.options.metric.length > 0) {
      defaultType = 'metric';
    } else if ((filters.options.plugin?.length ?? 0) > 1) {
      defaultType = 'plugin';
    } else if ((filters.options.strategy?.length ?? 0) > 1) {
      defaultType = 'strategy';
    } else if ((filters.options.severity?.length ?? 0) > 0) {
      defaultType = 'severity';
    } else if ((filters.options.policy?.length ?? 0) > 0) {
      defaultType = 'policy';
    }

    addFilter({
      type: defaultType,
      operator: defaultType === 'metric' ? 'eq' : 'equals',
      value: '',
    });
  }, [addFilter, filters.options]);

  const handleRemoveFilter = useCallback(
    (id: string) => {
      removeFilter(id);
      if (filters.values.length === 1) {
        setOpen(false);
      }
    },
    [filters.values, removeFilter],
  );

  const handleClearAll = useCallback(() => {
    resetFilters();
    setOpen(false);
  }, [resetFilters]);

  // Auto-add filter when opening with none
  useEffect(() => {
    if (open && filters.values.length === 0) {
      handleAddFilter();
    }
  }, [open, filters.values, handleAddFilter]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm">
          <SlidersHorizontal className="size-4 mr-2" />
          Filters
          {filters.appliedCount > 0 && (
            <span className="ml-1.5 flex size-5 items-center justify-center rounded-full bg-primary text-[10px] font-medium text-primary-foreground">
              {filters.appliedCount}
            </span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className="w-[min(500px,calc(100vw_-_1rem))] p-3"
        align="start"
        side="bottom"
        sideOffset={4}
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        <div className="space-y-3">
          {/* Header */}
          <div className="flex items-center justify-between">
            <h4 className="text-sm font-medium">Filters</h4>
            {filters.values.length > 0 && (
              <Button
                variant="ghost"
                size="sm"
                onClick={handleClearAll}
                className="h-auto px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
              >
                Clear all
              </Button>
            )}
          </div>

          {/* Filter rows */}
          {filters.values.length === 0 ? (
            <p className="text-sm text-muted-foreground">No filters applied</p>
          ) : (
            <div className="space-y-2">
              {filters.values.map((filter) => (
                <FilterRow
                  key={filter.id}
                  filter={filter}
                  onRemove={() => handleRemoveFilter(filter.id)}
                />
              ))}
            </div>
          )}

          {/* Add filter button */}
          <Button variant="outline" size="sm" onClick={handleAddFilter} className="w-full">
            <Plus className="mr-2 size-4" />
            Add filter
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
