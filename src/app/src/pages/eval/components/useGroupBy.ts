import { useSearchParamState } from '@app/hooks/useSearchParamState';
import { z } from 'zod';

// Matches the server's limit for the table endpoint's `groupBy` query parameter.
const GroupBySchema = z.string().min(1).max(256);

/**
 * Metadata key the results table is grouped by, stored in the `groupBy` URL search
 * param. `null` means no grouping.
 */
export function useGroupBy() {
  return useSearchParamState('groupBy', GroupBySchema);
}
