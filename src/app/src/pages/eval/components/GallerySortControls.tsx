import { useEffect, useState } from 'react';

import { Button } from '@app/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@app/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@app/components/ui/select';
import { cn } from '@app/lib/utils';
import { ArrowDownUp, GripVertical, Plus, X } from 'lucide-react';
import {
  compareGalleryValues,
  insertGalleryItem,
  mergeGalleryOrder,
  moveGalleryItem,
} from './gallerySorting';
import { useTableStore } from './store';

import type { GallerySortLevel, GallerySortSettings } from './gallerySorting';

interface GallerySortField {
  value: string;
  label: string;
  group: string;
}
type Level = { field: string; mode: GallerySortSettings['mode'] };
const MODES = {
  original: 'Original order',
  asc: 'Ascending',
  desc: 'Descending',
  custom: 'Manual value order',
  manual: 'Manual card order',
} as const;

function SortLevel({
  fields,
  values,
  level,
  index,
  order,
  onChange,
  onRemove,
}: {
  fields: GallerySortField[];
  values: string[];
  level: Level;
  index: number;
  order: string[];
  onChange: (level: Level, valueOrder?: string[]) => void;
  onRemove?: () => void;
}) {
  const [dragged, setDragged] = useState<string>();
  const [over, setOver] = useState<{ value: string; side: 'before' | 'after' }>();
  const { evalId, fetchMetadataValues, metadataValues } = useTableStore();
  const metadataKey =
    level.field === 'agent'
      ? 'agentHarness'
      : level.field === 'model'
        ? 'modelName'
        : level.field.startsWith('metadata:')
          ? level.field.slice(9)
          : level.field;
  const isMetadata =
    fields.find((field) => field.value === level.field)?.group === 'Run info' ||
    level.field.startsWith('metadata:');
  const numeric =
    ['score', 'latency', 'tokens', 'cost'].includes(level.field) ||
    level.field.startsWith('metric:');
  const compareOptions = (a: string, b: string) =>
    numeric ? Number(a) - Number(b) : compareGalleryValues(a, b);
  useEffect(() => {
    if (evalId && isMetadata) {
      fetchMetadataValues(evalId, metadataKey);
    }
  }, [evalId, isMetadata, metadataKey, fetchMetadataValues]);
  const options = Array.from(
    new Set([...values, ...(isMetadata ? (metadataValues[metadataKey] ?? []) : [])]),
  )
    .filter((value) => value !== '')
    .sort(compareOptions);
  const ranks = new Map(order.map((value, rank) => [value, rank]));
  if (level.mode === 'custom') {
    options.sort(
      (a, b) => (ranks.get(a) ?? Infinity) - (ranks.get(b) ?? Infinity) || compareOptions(a, b),
    );
  } else if (level.mode === 'desc') {
    options.reverse();
  }
  const reorder = (ordered: string[]) =>
    onChange({ ...level, mode: 'custom' }, mergeGalleryOrder(order, ordered));
  return (
    <section role="group" aria-label={`Sort level ${index + 1}`} className="space-y-2">
      <h5 className="text-xs font-medium text-muted-foreground">
        {index === 0 ? 'Sort by' : `Then by · ${index + 1}`}
      </h5>
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2">
        <Select
          value={level.field}
          onValueChange={(field) =>
            onChange({
              field,
              mode: level.mode === 'original' || level.mode === 'manual' ? 'asc' : level.mode,
            })
          }
        >
          <SelectTrigger
            aria-label={index === 0 ? 'Sort field' : `Sort field ${index + 1}`}
            className="min-w-0"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {Array.from(new Set(fields.map((field) => field.group))).map((group) => (
              <SelectGroup key={group}>
                <SelectLabel>{group}</SelectLabel>
                {fields
                  .filter((field) => field.group === group)
                  .map((field) => (
                    <SelectItem key={field.value} value={field.value}>
                      {field.label}
                    </SelectItem>
                  ))}
              </SelectGroup>
            ))}
          </SelectContent>
        </Select>
        <Select
          value={level.mode}
          onValueChange={(mode) => onChange({ ...level, mode: mode as Level['mode'] })}
        >
          <SelectTrigger
            aria-label={index === 0 ? 'Sort order' : `Sort order ${index + 1}`}
            className="min-w-0"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {Object.entries(MODES)
              .filter(
                ([mode]) => index === 0 || mode === 'asc' || mode === 'desc' || mode === 'custom',
              )
              .map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
          </SelectContent>
        </Select>
        <Button
          variant="ghost"
          size="icon"
          className="size-7"
          aria-label={`Remove sort level ${index + 1}`}
          onClick={onRemove}
          disabled={!onRemove}
        >
          <X className="size-4" />
        </Button>
      </div>
      {level.mode !== 'manual' && (
        <ol
          aria-label={index === 0 ? 'Sort field values' : `Sort field values ${index + 1}`}
          className="max-h-40 overflow-y-auto px-1 py-1 space-y-1"
        >
          {options.map((value, position) => (
            <li
              key={value}
              data-sort-value={value}
              className={cn(
                'relative flex items-center gap-2 rounded border border-border px-1 py-1 text-sm',
                dragged === value && 'opacity-50',
              )}
              onDragOver={(event) => {
                if (dragged) {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  const box = event.currentTarget.getBoundingClientRect();
                  setOver({
                    value,
                    side: event.clientY <= box.top + box.height / 2 ? 'before' : 'after',
                  });
                }
              }}
              onDrop={(event) => {
                if (dragged && over?.value === value) {
                  event.preventDefault();
                  reorder(insertGalleryItem(options, dragged, value, over.side));
                  setDragged(undefined);
                  setOver(undefined);
                }
              }}
            >
              {dragged && dragged !== value && over?.value === value && (
                <span
                  data-testid="sort-value-insertion-line"
                  aria-hidden="true"
                  className={cn(
                    'pointer-events-none absolute -left-1 -right-1 z-10 h-0.5 bg-primary',
                    over.side === 'before' ? '-top-1' : '-bottom-1',
                  )}
                />
              )}
              <Button
                variant="ghost"
                size="icon"
                className="size-7 shrink-0 cursor-grab active:cursor-grabbing"
                aria-label={`Move value ${value}`}
                draggable
                onDragStart={(event) => {
                  setDragged(value);
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', value);
                }}
                onDragEnd={() => {
                  setDragged(undefined);
                  setOver(undefined);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                    event.preventDefault();
                    const target = options[position + (event.key === 'ArrowUp' ? -1 : 1)];
                    if (target !== undefined) {
                      reorder(moveGalleryItem(options, value, target));
                    }
                  }
                }}
              >
                <GripVertical className="size-4" />
              </Button>
              <span className="min-w-0 break-words">{value}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

export default function GallerySortControls({
  fields,
  values,
  settings,
  onChange,
}: {
  fields: GallerySortField[];
  values: Record<string, string[]>;
  settings: GallerySortSettings;
  onChange: (settings: GallerySortSettings) => void;
}) {
  const [open, setOpen] = useState(false);
  const { evalId, fetchMetadataKeys } = useTableStore();
  useEffect(() => {
    if (open && evalId) {
      fetchMetadataKeys(evalId);
    }
  }, [open, evalId, fetchMetadataKeys]);
  const levels: Level[] = [
    { field: settings.field, mode: settings.mode },
    ...(settings.secondary ?? []),
  ];
  const available = fields.find((field) => !levels.some((level) => level.field === field.value));
  const activeCount =
    settings.mode === 'original' || settings.mode === 'manual' ? 0 : levels.length;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" aria-label="Sort results">
          <ArrowDownUp className="size-4" />
          {settings.mode === 'original'
            ? 'Sort'
            : settings.mode === 'manual'
              ? 'Sort: Manual cards'
              : `Sort: ${fields.find((field) => field.value === settings.field)?.label ?? settings.field}${activeCount > 1 ? ` +${activeCount - 1}` : ''}`}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-[min(560px,calc(100vw_-_1rem))] max-h-[min(75vh,var(--radix-popover-content-available-height))] overflow-y-auto space-y-3"
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <h4 className="text-sm font-medium">Sort results</h4>
        <p className="text-xs text-muted-foreground">
          Earlier levels take priority. Drag values to order them, or focus a handle and use ↑ / ↓.
        </p>
        <div className="space-y-3 divide-y divide-border">
          {levels.map((level, index) => (
            <div key={`${index}:${level.field}`} className={index > 0 ? 'pt-3' : undefined}>
              <SortLevel
                fields={fields.filter(
                  (field) =>
                    field.value === level.field ||
                    !levels.some((other) => other.field === field.value),
                )}
                values={values[level.field] ?? []}
                level={level}
                index={index}
                order={settings.valueOrders[level.field] ?? []}
                onChange={(next, order) => {
                  const secondary = [...(settings.secondary ?? [])];
                  if (index > 0) {
                    secondary[index - 1] = next as GallerySortLevel;
                  }
                  onChange({
                    ...settings,
                    ...(index > 0 && (settings.mode === 'manual' || settings.mode === 'original')
                      ? { mode: 'asc' as const }
                      : {}),
                    ...(index === 0 ? next : {}),
                    secondary,
                    valueOrders: order
                      ? { ...settings.valueOrders, [next.field]: order }
                      : settings.valueOrders,
                  });
                }}
                onRemove={
                  levels.length > 1
                    ? () => {
                        if (index === 0) {
                          const [first, ...rest] = settings.secondary!;
                          onChange({ ...settings, ...first, secondary: rest });
                        } else {
                          onChange({
                            ...settings,
                            secondary: settings.secondary?.filter(
                              (_, position) => position !== index - 1,
                            ),
                          });
                        }
                      }
                    : undefined
                }
              />
            </div>
          ))}
        </div>
        <Button
          variant="outline"
          size="sm"
          className="w-full"
          disabled={!available}
          onClick={() => {
            if (available) {
              onChange({
                ...settings,
                mode:
                  settings.mode === 'original' || settings.mode === 'manual'
                    ? 'asc'
                    : settings.mode,
                secondary: [...(settings.secondary ?? []), { field: available.value, mode: 'asc' }],
              });
            }
          }}
        >
          <Plus className="size-4" />
          Add sort level
        </Button>
      </PopoverContent>
    </Popover>
  );
}
