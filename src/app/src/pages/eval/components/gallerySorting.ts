export type GallerySortValue = string | number | boolean | null | undefined;

export interface GallerySortLevel {
  field: string;
  mode: 'asc' | 'desc' | 'custom';
}

export interface GallerySortSettings {
  field: string;
  mode: 'original' | 'asc' | 'desc' | 'custom' | 'manual';
  valueOrders: Record<string, string[]>;
  cardOrder: string[];
  secondary?: GallerySortLevel[];
}

export const DEFAULT_GALLERY_SORT: GallerySortSettings = {
  field: 'model',
  mode: 'original',
  valueOrders: {},
  cardOrder: [],
};

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function compareGalleryValues(a: GallerySortValue, b: GallerySortValue): number {
  return typeof a === 'number' && typeof b === 'number'
    ? a - b
    : collator.compare(String(a), String(b));
}

function isMissing(value: GallerySortValue): boolean {
  return value === undefined || value === null || value === '';
}

export function sortGalleryEntries<
  T extends { key: string; sortValues: Record<string, GallerySortValue> },
>(entries: T[], settings: GallerySortSettings): T[] {
  if (settings.mode === 'original') {
    return entries;
  }
  const cardRanks = new Map(settings.cardOrder.map((value, index) => [value, index]));
  const levels = [
    { field: settings.field, mode: settings.mode },
    ...(settings.secondary ?? []),
  ].map((level) => ({
    ...level,
    ranks: new Map((settings.valueOrders[level.field] ?? []).map((value, index) => [value, index])),
  }));
  return [...entries].sort((a, b) => {
    if (settings.mode === 'manual') {
      return (cardRanks.get(a.key) ?? Infinity) - (cardRanks.get(b.key) ?? Infinity) || 0;
    }
    for (const level of levels) {
      const av = a.sortValues[level.field];
      const bv = b.sortValues[level.field];
      if (isMissing(av) || isMissing(bv)) {
        const missing = Number(isMissing(av)) - Number(isMissing(bv));
        if (missing) {
          return missing;
        }
        continue;
      }
      if (level.mode === 'custom') {
        const rank =
          (level.ranks.get(String(av)) ?? Infinity) - (level.ranks.get(String(bv)) ?? Infinity);
        if (rank) {
          return rank;
        }
      }
      const compared = compareGalleryValues(av, bv) * (level.mode === 'desc' ? -1 : 1);
      if (compared) {
        return compared;
      }
    }
    return 0;
  });
}

/** Place an item at the indicated gap, accounting for removal of its original slot. */
export function insertGalleryItem(
  values: string[],
  from: string,
  target: string,
  side: 'before' | 'after',
): string[] {
  if (from === target || !values.includes(from) || !values.includes(target)) {
    return values;
  }
  const result = values.filter((value) => value !== from);
  result.splice(result.indexOf(target) + (side === 'after' ? 1 : 0), 0, from);
  return result;
}

/** Replace visible slots while keeping filtered-out items in the saved order. */
export function mergeGalleryOrder(saved: string[], visible: string[]): string[] {
  const visibleSet = new Set(visible);
  const savedSet = new Set(saved);
  const combined = [...saved, ...visible.filter((key) => !savedSet.has(key))];
  let index = 0;
  return combined.map((key) => (visibleSet.has(key) ? visible[index++] : key));
}

export function moveGalleryItem(values: string[], from: string, to: string): string[] {
  const source = values.indexOf(from);
  const target = values.indexOf(to);
  if (source < 0 || target < 0 || source === target) {
    return values;
  }
  const result = [...values];
  result.splice(source, 1);
  result.splice(target, 0, from);
  return result;
}
