import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@app/components/ui/select';
import { useTableStore } from './store';
import { useGroupBy } from './useGroupBy';

// Radix Select items need a non-empty value, so "no grouping" uses a sentinel.
const NO_GROUPING = '__promptfoo_no_grouping__';

/** Chooses the metadata key that groups the results table, persisted in the URL. */
export function GroupBySelector() {
  const [groupBy, setGroupBy] = useGroupBy();
  const { evalId, metadataKeys, metadataKeysLoading, metadataKeysError, fetchMetadataKeys } =
    useTableStore();

  // Keep the active key selectable before the eval's keys have loaded. Blank keys are dropped:
  // Radix Select rejects an empty item value, and a blank label could not be told apart.
  const keys = (
    groupBy && !metadataKeys.includes(groupBy) ? [groupBy, ...metadataKeys] : metadataKeys
  ).filter((key) => key.trim() !== '');

  const handleOpenChange = (open: boolean) => {
    if (open && evalId && !metadataKeysLoading && metadataKeys.length === 0) {
      fetchMetadataKeys(evalId);
    }
  };

  return (
    <Select
      value={groupBy ?? NO_GROUPING}
      onValueChange={(value) => setGroupBy(value === NO_GROUPING ? null : value)}
      onOpenChange={handleOpenChange}
    >
      <SelectTrigger
        aria-label="Group results by metadata key"
        className="h-8 w-auto min-w-[150px] max-w-[260px] gap-1 text-xs"
      >
        <span className="text-muted-foreground">Group by:</span>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={NO_GROUPING}>None</SelectItem>
        {keys.map((key) => (
          <SelectItem key={key} value={key}>
            {key}
          </SelectItem>
        ))}
        {metadataKeysLoading && (
          <SelectItem value="__promptfoo_loading__" disabled>
            Loading metadata keys…
          </SelectItem>
        )}
        {!metadataKeysLoading && keys.length === 0 && (
          <SelectItem value="__promptfoo_empty__" disabled>
            {metadataKeysError ? 'Could not load metadata keys' : 'No metadata keys in this eval'}
          </SelectItem>
        )}
      </SelectContent>
    </Select>
  );
}
