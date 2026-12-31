import { HIDDEN_METADATA_KEYS } from '@app/constants';
import { useSearchParamState } from '@app/hooks/useSearchParamState';
import { z } from 'zod';

export function isGroupByKey(key: string) {
  const name = key.trim();
  return (
    key.length <= 256 &&
    name !== '' &&
    !HIDDEN_METADATA_KEYS.includes(name) &&
    !name.startsWith('__promptfoo.')
  );
}

const GroupBySchema = z.string().refine(isGroupByKey);

/**
 * Metadata key the results table is grouped by, stored in the `groupBy` URL search
 * param. `null` means no grouping.
 */
export function useGroupBy() {
  return useSearchParamState('groupBy', GroupBySchema);
}
