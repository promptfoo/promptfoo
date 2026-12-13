import * as React from 'react';

import { Button } from '@app/components/ui/button';
import { Input } from '@app/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@app/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@app/components/ui/select';
import { cn } from '@app/lib/utils';
import deepEqual from 'fast-deep-equal';
import { Filter, Plus, X } from 'lucide-react';
import type { Column, ColumnFiltersState, Table } from '@tanstack/react-table';

const preventPortaledContentDismissal: NonNullable<
  React.ComponentProps<typeof PopoverContent>['onInteractOutside']
> = (e) => {
  // Prevent popover from closing when interacting with portaled Select/Popover content.
  // Radix Select renders its dropdown in a separate portal, which can be interpreted
  // as an outside click by the parent Popover's DismissableLayer.
  const target = e.target as HTMLElement | null;
  if (
    target?.closest?.(
      '[role="listbox"], [data-radix-select-viewport], [data-radix-popover-content]',
    )
  ) {
    e.preventDefault();
  }
};

interface DataTableFilterProps<TData> {
  table: Table<TData>;
  columnFilters: ColumnFiltersState;
}

export type ComparisonOperator =
  | 'contains'
  | 'equals'
  | 'startsWith'
  | 'endsWith'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte';

export type SelectOperator = 'equals' | 'notEquals' | 'isAny';

export type FilterOperator = ComparisonOperator | SelectOperator;

export const COMPARISON_OPERATORS: { value: ComparisonOperator; label: string }[] = [
  { value: 'contains', label: 'contains' },
  { value: 'equals', label: 'equals' },
  { value: 'startsWith', label: 'starts with' },
  { value: 'endsWith', label: 'ends with' },
  { value: 'gt', label: '>' },
  { value: 'gte', label: '>=' },
  { value: 'lt', label: '<' },
  { value: 'lte', label: '<=' },
];

export const SELECT_OPERATORS: { value: SelectOperator; label: string }[] = [
  { value: 'equals', label: 'equals' },
  { value: 'notEquals', label: 'not equals' },
  { value: 'isAny', label: 'is any of' },
];

export interface FilterOption {
  label: string;
  value: string;
}

export const operatorFilterFn = (
  row: { getValue: (columnId: string) => unknown },
  columnId: string,
  filterValue: unknown,
): boolean => {
  if (!filterValue || typeof filterValue !== 'object') {
    return true;
  }

  const { operator, value } = filterValue as { operator: string; value: unknown };

  const hasValue = Array.isArray(value) ? value.length > 0 : Boolean(value);
  if (!hasValue) {
    return true;
  }

  const cellValue = row.getValue(columnId);
  const cellString = String(cellValue ?? '').toLowerCase();

  switch (operator) {
    case 'contains':
    case 'startsWith':
    case 'endsWith': {
      const filterString = String(value).toLowerCase();
      return cellString[operator === 'contains' ? 'includes' : operator](filterString);
    }
    case 'equals': {
      const filterString = String(value).toLowerCase();
      return cellString === filterString;
    }
    case 'gt': {
      const numCell = Number(cellValue);
      const numFilter = Number(value);
      return !isNaN(numCell) && !isNaN(numFilter) && numCell > numFilter;
    }
    case 'gte': {
      const numCell = Number(cellValue);
      const numFilter = Number(value);
      return !isNaN(numCell) && !isNaN(numFilter) && numCell >= numFilter;
    }
    case 'lt': {
      const numCell = Number(cellValue);
      const numFilter = Number(value);
      return !isNaN(numCell) && !isNaN(numFilter) && numCell < numFilter;
    }
    case 'lte': {
      const numCell = Number(cellValue);
      const numFilter = Number(value);
      return !isNaN(numCell) && !isNaN(numFilter) && numCell <= numFilter;
    }
    case 'notEquals': {
      const filterString = String(value).toLowerCase();
      return cellString !== filterString;
    }
    case 'isAny': {
      if (!Array.isArray(value)) {
        return false;
      }
      const filterValues = value.map((v) => String(v).toLowerCase());
      return filterValues.includes(cellString);
    }
    default:
      return cellString.includes(String(value).toLowerCase());
  }
};

export interface FilterMetadata {
  isSelectFilter: boolean;
  filterOptions: FilterOption[];
}

export const getFilterMetadata = <TData,>(column: Column<TData, unknown>): FilterMetadata => {
  const filterVariant = column.columnDef.meta?.filterVariant as 'select' | undefined;
  const filterOptions = column.columnDef.meta?.filterOptions as FilterOption[] | undefined;

  return {
    isSelectFilter: filterVariant === 'select' && filterOptions !== undefined,
    filterOptions: filterOptions ?? [],
  };
};

export interface HeaderFilterState {
  operator: FilterOperator;
  value: string | string[];
}

function getFilterOperator(isSelectFilter: boolean, operator: unknown): FilterOperator {
  const options = isSelectFilter ? SELECT_OPERATORS : COMPARISON_OPERATORS;
  return options.find((option) => option.value === operator)?.value ?? options[0].value;
}

function getHeaderFilterState(isSelectFilter: boolean, filterValue: unknown): HeaderFilterState {
  const { operator, value } =
    typeof filterValue === 'object' && filterValue !== null
      ? (filterValue as { operator?: unknown; value?: unknown })
      : {};

  return {
    operator: getFilterOperator(isSelectFilter, operator),
    value:
      isSelectFilter && Array.isArray(value)
        ? value.map((entry) => String(entry))
        : typeof value === 'string'
          ? value
          : '',
  };
}

const hasFilterValue = (value: unknown): boolean => {
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (typeof value === 'object' && value !== null) {
    const filterValue = value as { value?: string | string[] };
    return filterValue.value !== undefined && hasFilterValue(filterValue.value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value);
  }
  return Boolean(value);
};

const normalizeFilterValueForMatch = (value: string | string[]) => {
  return Array.isArray(value) ? [...value].map((entry) => String(entry)).sort() : [String(value)];
};

const isSameFilterValue = (left: string | string[], right: string | string[]): boolean => {
  const normalizedLeft = normalizeFilterValueForMatch(left);
  const normalizedRight = normalizeFilterValueForMatch(right);

  return (
    normalizedLeft.length === normalizedRight.length &&
    normalizedLeft.every((entry, index) => entry === normalizedRight[index])
  );
};

interface ActiveFilter {
  id: string;
  columnId: string;
  operator: FilterOperator;
  value: string | string[]; // Can be array for multi-select
}

interface ColumnFilterDisplay {
  id: string;
  columnId: string;
  columnHeader: string;
  operator: FilterOperator;
  value: string | string[];
  isSelectFilter: boolean;
  filterOptions: FilterOption[];
}

const formatMultiSelectSummary = (selectedValues: string[], options: FilterOption[]): string => {
  if (selectedValues.length === 0) {
    return 'No values selected';
  }
  if (selectedValues.length > 2) {
    return `${selectedValues.length} selected`;
  }
  const labels = selectedValues.map(
    (entry) => options.find((option) => option.value === entry)?.label || entry,
  );
  return `${selectedValues.length} selected: ${labels.join(', ')}`;
};

function OperatorSelect({
  operator,
  options,
  columnHeader,
  className,
  onChange,
}: {
  operator: FilterOperator;
  options: { value: FilterOperator; label: string }[];
  columnHeader: string;
  className: string;
  onChange: (operator: FilterOperator) => void;
}) {
  return (
    <Select value={operator} onValueChange={onChange}>
      <SelectTrigger aria-label={`Operator for ${columnHeader} filter`} className={className}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map(({ value, label }) => (
          <SelectItem key={value} value={value}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function SelectFilterInput({
  operator,
  value,
  options,
  columnHeader,
  onChange,
}: {
  operator: FilterOperator;
  value: string | string[];
  options: FilterOption[];
  columnHeader: string;
  onChange: (changes: { operator?: FilterOperator; value: string | string[] }) => void;
}) {
  const singleValue = Array.isArray(value) ? value[0] || '' : value;
  const selectedValues = Array.isArray(value) ? value : value ? [value] : [];
  const selectedSummary = formatMultiSelectSummary(selectedValues, options);

  const handleOperatorChange = (next: FilterOperator) => {
    // The toolbar starts a new multi-selection instead of carrying over a single value.
    const multiple = Array.isArray(value) ? value : [];
    onChange({ operator: next, value: next === 'isAny' ? multiple : singleValue });
  };

  const handleMultiSelectToggle = (optionValue: string) => {
    // Use the normalized selectedValues so a string-shaped value isn't silently
    // dropped on the first toggle when the UI was already showing it as selected.
    const newValues = selectedValues.includes(optionValue)
      ? selectedValues.filter((v) => v !== optionValue)
      : [...selectedValues, optionValue];
    onChange({ value: newValues });
  };

  return (
    <>
      <OperatorSelect
        operator={operator}
        options={SELECT_OPERATORS}
        columnHeader={columnHeader}
        className="h-8 w-[110px] shrink-0"
        onChange={handleOperatorChange}
      />

      {operator === 'isAny' ? (
        <Popover>
          <PopoverTrigger asChild>
            <Button
              variant="outline"
              aria-label={`Value for ${columnHeader} filter: ${selectedSummary}`}
              className="h-8 min-w-[150px] flex-1 justify-start font-normal"
            >
              {selectedValues.length > 0 ? (
                <span className="truncate">{selectedSummary}</span>
              ) : (
                <span className="text-gray-500 dark:text-gray-400">Select values...</span>
              )}
            </Button>
          </PopoverTrigger>
          <PopoverContent className="w-[200px] p-2" align="start">
            <div className="space-y-1">
              {options.map((option) => {
                const isSelected = selectedValues.includes(option.value);
                return (
                  <label
                    key={option.value}
                    className="flex w-full cursor-pointer items-center space-x-2 rounded-sm px-2 py-1.5 hover:bg-accent focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2"
                  >
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => handleMultiSelectToggle(option.value)}
                      className="sr-only"
                    />
                    <div
                      className={cn(
                        'size-4 border border-input rounded flex items-center justify-center',
                        isSelected && 'bg-primary border-primary text-primary-foreground',
                      )}
                      aria-hidden="true"
                    >
                      {isSelected && <span className="text-xs">✓</span>}
                    </div>
                    <span className="text-sm">{option.label}</span>
                  </label>
                );
              })}
            </div>
          </PopoverContent>
        </Popover>
      ) : (
        <Select value={singleValue} onValueChange={(value) => onChange({ value })}>
          <SelectTrigger
            aria-label={`Value for ${columnHeader} filter`}
            className="h-8 min-w-[150px] flex-1"
          >
            <SelectValue placeholder="Select value..." />
          </SelectTrigger>
          <SelectContent>
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </>
  );
}

export function DataTableHeaderFilter<TData>({
  column,
  filterValue,
}: {
  column: Column<TData, unknown>;
  filterValue: unknown;
}) {
  const { isSelectFilter, filterOptions } = getFilterMetadata(column);
  const hasActiveFilter = column.getIsFiltered();
  const applied = React.useMemo(
    () => getHeaderFilterState(isSelectFilter, filterValue),
    [isSelectFilter, filterValue],
  );
  const previousApplied = React.useRef(applied);
  const [{ operator, value }, setDraft] = React.useState(applied);
  const singleValue = Array.isArray(value) ? (value[0] ?? '') : value;
  const multiSelectValues = Array.isArray(value) ? value : value ? [value] : [];
  const multiSelectSummary = formatMultiSelectSummary(multiSelectValues, filterOptions);
  const [isMultiSelectOpen, setIsMultiSelectOpen] = React.useState<boolean>(false);
  const multiSelectDropdownId = React.useId();
  const multiSelectTriggerRef = React.useRef<HTMLButtonElement>(null);
  const columnHeader =
    typeof column.columnDef.header === 'string' ? column.columnDef.header : column.id;

  React.useEffect(() => {
    // A controlled caller can repeat the same filter while an edit is pending.
    if (deepEqual(previousApplied.current, applied)) {
      return;
    }
    previousApplied.current = applied;
    setDraft((current) => {
      // A blank text filter has no table entry, but can still have a chosen operator.
      if (!isSelectFilter && filterValue === undefined && current.value === '') {
        return current;
      }
      return applied;
    });
  }, [applied, isSelectFilter, filterValue]);

  React.useEffect(() => {
    setIsMultiSelectOpen(operator === 'isAny');
  }, [operator]);

  function setFilterValue(nextOperator: FilterOperator, nextValue: string | string[]) {
    const next = { operator: nextOperator, value: nextValue };
    setDraft(next);
    column.setFilterValue(nextValue === '' ? undefined : next);
  }

  const handleClearFilter = () => setFilterValue(isSelectFilter ? 'equals' : 'contains', '');

  const handleOperatorChange = (nextOperator: FilterOperator) => {
    setFilterValue(nextOperator, nextOperator === 'isAny' ? multiSelectValues : singleValue);
  };

  const handleMultiSelectChange = (optionValue: string) => {
    const nextValues = multiSelectValues.includes(optionValue)
      ? multiSelectValues.filter((entry) => entry !== optionValue)
      : [...multiSelectValues, optionValue];
    setFilterValue('isAny', nextValues);
  };

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          aria-label={`Filter ${columnHeader}`}
          className={cn(
            'h-6 w-6 p-0',
            hasActiveFilter
              ? 'text-blue-700 dark:text-blue-100'
              : 'text-zinc-400 dark:text-zinc-500',
          )}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          <Filter className="size-4" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className="w-fit min-w-[320px] max-w-[min(90vw,560px)] overflow-visible p-3"
        align="start"
        onEscapeKeyDown={(event) => {
          // When the multi-select dropdown is open, Escape should close it
          // and leave the parent popover open.
          if (isMultiSelectOpen) {
            event.preventDefault();
            setIsMultiSelectOpen(false);
            multiSelectTriggerRef.current?.focus();
          }
        }}
        onInteractOutside={
          // Prevent popover from closing when interacting with portaled Select content.
          // Radix Select renders its dropdown in a separate portal, which can be interpreted
          // as an outside click by the parent Popover's DismissableLayer.
          preventPortaledContentDismissal
        }
      >
        <div className="space-y-3">
          <h4 className="text-sm font-medium truncate">{`Filter ${columnHeader}`}</h4>
          <div className="grid min-w-0 items-center gap-1.5 [grid-template-columns:110px_minmax(140px,1fr)_auto]">
            <OperatorSelect
              operator={operator}
              options={isSelectFilter ? SELECT_OPERATORS : COMPARISON_OPERATORS}
              columnHeader={columnHeader}
              className="h-8 w-full"
              onChange={handleOperatorChange}
            />
            {isSelectFilter ? (
              operator === 'isAny' ? (
                <div className="relative min-w-0 w-full">
                  <Button
                    ref={multiSelectTriggerRef}
                    variant="outline"
                    aria-label={`Value for ${columnHeader} filter: ${multiSelectSummary}`}
                    aria-haspopup="dialog"
                    aria-controls={multiSelectDropdownId}
                    aria-expanded={isMultiSelectOpen}
                    className="h-8 w-full min-w-0 overflow-hidden justify-start font-normal"
                    onMouseDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      setIsMultiSelectOpen((prev) => !prev);
                    }}
                  >
                    {multiSelectValues.length > 0 ? (
                      <span className="truncate">{multiSelectSummary}</span>
                    ) : (
                      <span className="text-zinc-500 dark:text-zinc-400">Select values...</span>
                    )}
                  </Button>
                  {isMultiSelectOpen && (
                    <div
                      id={multiSelectDropdownId}
                      role="dialog"
                      aria-label={`Select values for ${columnHeader} filter`}
                      className="absolute left-0 right-0 top-full mt-1 w-full rounded-md border border-border bg-white dark:bg-zinc-900 shadow-md p-2 z-(--z-dropdown)"
                    >
                      <div className="space-y-1">
                        {filterOptions.map((option) => {
                          const isSelected = multiSelectValues.includes(option.value);

                          return (
                            <label
                              key={option.value}
                              className="flex w-full cursor-pointer items-center space-x-2 rounded-sm px-2 py-1.5 hover:bg-zinc-100 focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2 dark:hover:bg-zinc-800"
                              onMouseDown={(event) => event.stopPropagation()}
                              onClick={(event) => {
                                event.stopPropagation();
                              }}
                            >
                              <input
                                type="checkbox"
                                checked={isSelected}
                                onChange={() => handleMultiSelectChange(option.value)}
                                className="sr-only"
                              />
                              <div
                                className={`size-4 border rounded flex items-center justify-center ${
                                  isSelected
                                    ? 'bg-zinc-900 border-zinc-900 text-white dark:bg-zinc-100 dark:border-zinc-100 dark:text-zinc-900'
                                    : 'border-zinc-300 dark:border-zinc-600'
                                }`}
                                aria-hidden="true"
                              >
                                {isSelected && <span className="text-xs">✓</span>}
                              </div>
                              <span className="text-sm">{option.label}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <Select
                  value={singleValue}
                  onValueChange={(nextValue) => setFilterValue(operator, nextValue)}
                >
                  <SelectTrigger
                    aria-label={`Value for ${columnHeader} filter`}
                    className="h-8 w-full min-w-0"
                  >
                    <SelectValue placeholder="Select value..." />
                  </SelectTrigger>
                  <SelectContent>
                    {filterOptions.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )
            ) : (
              <Input
                aria-label={`Value for ${columnHeader} filter`}
                placeholder="Value..."
                value={singleValue}
                onChange={(event) => setFilterValue(operator, event.target.value)}
                className="h-8 w-full min-w-0"
              />
            )}

            <Button
              variant="ghost"
              size="sm"
              onClick={handleClearFilter}
              className="h-8 px-2 text-xs shrink-0 whitespace-nowrap"
            >
              Clear
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function DataTableFilter<TData>({ table, columnFilters }: DataTableFilterProps<TData>) {
  const [open, setOpen] = React.useState(false);
  const [activeFilters, setActiveFilters] = React.useState<ActiveFilter[]>([]);

  // Get filterable columns (exclude select column and hidden columns)
  const filterableColumns = React.useMemo(() => {
    return table
      .getAllColumns()
      .filter(
        (column) =>
          column.getCanFilter() &&
          column.id !== 'select' &&
          typeof column.columnDef.header === 'string',
      );
  }, [table]);

  // Helper to get column metadata
  const getColumnMetadata = React.useCallback(
    (columnId: string) => {
      const column = table.getColumn(columnId);
      if (!column) {
        return {
          column,
          isSelectFilter: false,
          filterOptions: [],
        };
      }
      const { isSelectFilter, filterOptions } = getFilterMetadata(column);
      return {
        column,
        isSelectFilter,
        filterOptions,
      };
    },
    [table],
  );

  const createDefaultFilter = React.useCallback((): ActiveFilter | null => {
    if (filterableColumns.length === 0) {
      return null;
    }
    const firstColumn = filterableColumns[0];
    const { isSelectFilter } = getColumnMetadata(firstColumn.id);

    return {
      id: crypto.randomUUID(),
      columnId: firstColumn.id,
      operator: isSelectFilter ? 'equals' : 'contains',
      value: '',
    };
  }, [filterableColumns, getColumnMetadata]);

  const addFilter = React.useCallback(() => {
    const newFilter = createDefaultFilter();
    if (!newFilter) {
      return;
    }
    setActiveFilters((prevFilters) => [...prevFilters, newFilter]);
  }, [createDefaultFilter]);

  // Apply filter with operator
  const applyFilter = React.useCallback(
    (filter: ActiveFilter) => {
      const column = table.getColumn(filter.columnId);

      // Check if filter has a value (handle both string and array)
      const hasValue = Array.isArray(filter.value)
        ? filter.value.length > 0
        : Boolean(filter.value);

      if (!column || !hasValue) {
        column?.setFilterValue(undefined);
        return;
      }

      // Set filter value as object with operator info
      column.setFilterValue({ operator: filter.operator, value: filter.value });
    },
    [table],
  );

  const removeFilter = React.useCallback(
    (id: string) => {
      setActiveFilters((prevFilters) => {
        const filter = prevFilters.find((f) => f.id === id);
        const remainingFilters = prevFilters.filter((f) => f.id !== id);

        if (filter) {
          // Only clear column filter if no other filters reference this column
          queueMicrotask(() => {
            const otherFiltersOnSameColumn = remainingFilters.filter(
              (f) => f.columnId === filter.columnId,
            );
            if (otherFiltersOnSameColumn.length === 0) {
              const column = table.getColumn(filter.columnId);
              column?.setFilterValue(undefined);
            }
          });
        }
        return remainingFilters;
      });
    },
    [table],
  );

  const updateFilter = React.useCallback(
    (id: string, updates: Partial<ActiveFilter>) => {
      setActiveFilters((prevFilters) => {
        const updatedFilters = prevFilters.map((f) => {
          if (f.id === id) {
            return { ...f, ...updates };
          }
          return f;
        });

        // Apply the filter after state update (in a microtask to avoid setState during render)
        const updatedFilter = updatedFilters.find((f) => f.id === id);
        if (updatedFilter) {
          queueMicrotask(() => applyFilter(updatedFilter));
        }

        return updatedFilters;
      });
    },
    [applyFilter],
  );

  const clearAllFilters = React.useCallback(() => {
    table.getAllColumns().forEach((column) => {
      if (column.getCanFilter()) {
        column.setFilterValue(undefined);
      }
    });
    setActiveFilters([]);
  }, [table]);

  const activeFilterCount = React.useMemo(() => {
    return columnFilters
      .map((filter) => ({
        column: table.getColumn(filter.id),
        filterValue: filter.value,
      }))
      .filter(({ column, filterValue }) => column?.getCanFilter() && hasFilterValue(filterValue))
      .length;
  }, [columnFilters, table]);

  const columnFiltersDisplay = React.useMemo(() => {
    return columnFilters
      .map((filterState): ColumnFilterDisplay | null => {
        const column = table.getColumn(filterState.id);
        if (!column || !column.getCanFilter()) {
          return null;
        }

        const { isSelectFilter, filterOptions } = getColumnMetadata(filterState.id);
        const filterValue = filterState.value;
        const { operator, value: rawValue } =
          filterValue !== null && typeof filterValue === 'object'
            ? (filterValue as { operator?: unknown; value?: unknown })
            : { operator: undefined, value: filterValue };

        const hasValue = hasFilterValue(rawValue);
        if (!hasValue) {
          return null;
        }

        return {
          id: filterState.id,
          columnId: filterState.id,
          columnHeader:
            typeof column.columnDef.header === 'string' ? column.columnDef.header : filterState.id,
          operator: getFilterOperator(isSelectFilter, operator),
          value: Array.isArray(rawValue)
            ? rawValue.map((entry) => String(entry))
            : String(rawValue),
          isSelectFilter,
          filterOptions,
        };
      })
      .filter((filter) => filter !== null) as ColumnFilterDisplay[];
  }, [columnFilters, getColumnMetadata, table]);

  // Auto-add a filter row when popover opens with no existing filters
  const handleOpenChange = React.useCallback(
    (nextOpen: boolean) => {
      setOpen(nextOpen);
      if (!nextOpen) {
        return;
      }

      if (columnFiltersDisplay.length > 0) {
        setActiveFilters(
          columnFiltersDisplay.map((filter) => ({
            id: `column-filter-${filter.id}`,
            columnId: filter.columnId,
            operator: filter.operator,
            value: filter.value,
          })),
        );
        return;
      }

      const defaultFilter = createDefaultFilter();
      setActiveFilters(defaultFilter ? [defaultFilter] : []);
    },
    [columnFiltersDisplay, createDefaultFilter],
  );

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="relative h-11 sm:h-8">
          <Filter className="mr-2 size-4" />
          Filters
          {activeFilterCount > 0 && (
            <span className="ml-1.5 flex size-5 items-center justify-center rounded-full bg-primary text-[10px] font-medium text-primary-foreground">
              {activeFilterCount}
            </span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className="w-[min(520px,calc(100vw-1rem))] p-3"
        align="start"
        onInteractOutside={preventPortaledContentDismissal}
      >
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h4 className="text-sm font-medium">Filters</h4>
            {(activeFilters.length > 0 || activeFilterCount > 0) && (
              <Button
                variant="ghost"
                size="sm"
                onClick={clearAllFilters}
                className="h-auto px-2 py-1 text-xs text-gray-500 dark:text-gray-400 hover:text-foreground"
              >
                Clear all
              </Button>
            )}
          </div>

          <div className="space-y-2">
            {activeFilters.map((filter, filterIndex) => {
              const { column, isSelectFilter, filterOptions } = getColumnMetadata(filter.columnId);
              const columnHeader =
                typeof column?.columnDef.header === 'string'
                  ? column.columnDef.header
                  : filter.columnId;

              return (
                <div
                  key={filter.id}
                  data-testid="data-table-filter-row"
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {/* Column selector */}
                  <Select
                    value={filter.columnId}
                    onValueChange={(value) => {
                      // Only clear old column filter if no other filters are using it
                      const otherFiltersOnSameColumn = activeFilters.filter(
                        (f) => f.id !== filter.id && f.columnId === filter.columnId,
                      );
                      if (otherFiltersOnSameColumn.length === 0) {
                        const oldColumn = table.getColumn(filter.columnId);
                        oldColumn?.setFilterValue(undefined);
                      }
                      // Update to new column
                      updateFilter(filter.id, { columnId: value, value: '' });
                    }}
                  >
                    <SelectTrigger
                      aria-label={`Column for filter ${filterIndex + 1}`}
                      className="h-8 w-[110px] shrink-0"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {filterableColumns.map((column) => (
                        <SelectItem key={column.id} value={column.id}>
                          {typeof column.columnDef.header === 'string'
                            ? column.columnDef.header
                            : column.id}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  {isSelectFilter ? (
                    <SelectFilterInput
                      operator={filter.operator}
                      value={filter.value}
                      options={filterOptions}
                      columnHeader={columnHeader}
                      onChange={(changes) => updateFilter(filter.id, changes)}
                    />
                  ) : (
                    <>
                      <OperatorSelect
                        operator={filter.operator}
                        options={COMPARISON_OPERATORS}
                        columnHeader={columnHeader}
                        className="h-8 w-[110px] shrink-0"
                        onChange={(operator) => updateFilter(filter.id, { operator })}
                      />
                      <Input
                        aria-label={`Value for ${columnHeader} filter`}
                        placeholder="Value..."
                        value={typeof filter.value === 'string' ? filter.value : ''}
                        onChange={(event) => updateFilter(filter.id, { value: event.target.value })}
                        className="h-8 min-w-[150px] flex-1"
                      />
                    </>
                  )}

                  {/* Remove button */}
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`Remove filter for ${columnHeader}`}
                    onClick={() => removeFilter(filter.id)}
                    className="size-8 p-0 shrink-0"
                  >
                    <X className="size-4" />
                  </Button>
                </div>
              );
            })}
            {columnFiltersDisplay
              .filter(
                (filter) =>
                  !activeFilters.find(
                    (activeFilter) =>
                      activeFilter.columnId === filter.columnId &&
                      activeFilter.operator === filter.operator &&
                      isSameFilterValue(activeFilter.value, filter.value),
                  ),
              )
              .map((filter) => (
                <div
                  key={`column-${filter.id}`}
                  data-testid="data-table-static-filter-row"
                  className="flex flex-wrap items-center gap-1.5"
                >
                  <div className="h-8 w-[110px] px-3 py-1.5 text-xs rounded-md border border-input bg-background shrink-0">
                    <span className="truncate">{filter.columnHeader}</span>
                  </div>
                  <div className="flex min-h-8 h-8 min-w-[150px] flex-1 items-center border rounded-md bg-gray-100/50 dark:bg-gray-800/50 px-3 text-sm">
                    {filter.isSelectFilter ? (
                      <span className="truncate">
                        {`${filter.operator} ${
                          Array.isArray(filter.value)
                            ? filter.value.length <= 2
                              ? filter.value
                                  .map(
                                    (entry) =>
                                      filter.filterOptions.find((option) => option.value === entry)
                                        ?.label || entry,
                                  )
                                  .join(', ')
                              : `${filter.value.length} selected`
                            : filter.value
                        }`}
                      </span>
                    ) : (
                      <span className="truncate">{`${filter.operator} ${filter.value}`}</span>
                    )}
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`Remove filter for ${filter.columnHeader}`}
                    onClick={() => table.getColumn(filter.columnId)?.setFilterValue(undefined)}
                    className="size-8 p-0 shrink-0"
                  >
                    <X className="size-4" />
                  </Button>
                </div>
              ))}
          </div>

          <Button
            variant="outline"
            size="sm"
            onClick={addFilter}
            className="w-full"
            disabled={filterableColumns.length === 0}
          >
            <Plus className="mr-2 size-4" />
            Add filter
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
