import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@app/components/ui/select';
import { useTableStore } from './store';
import { isGroupByKey, useGroupBy } from './useGroupBy';

// Keep metadata keys distinct from the select's control values.
const KEY_PREFIX = 'key:';

/** Chooses the metadata key that groups the results table, persisted in the URL. */
export function GroupBySelector() {
  const [groupBy, setGroupBy] = useGroupBy();
  const { evalId, metadataKeys, metadataKeysLoading, metadataKeysError, fetchMetadataKeys } =
    useTableStore();

  // Keep a valid URL key selectable before the eval's keys have loaded.
  const keys = (
    groupBy && !metadataKeys.includes(groupBy) ? [groupBy, ...metadataKeys] : metadataKeys
  ).filter(isGroupByKey);

  const handleOpenChange = (open: boolean) => {
    if (open && evalId && !metadataKeysLoading && metadataKeys.length === 0) {
      fetchMetadataKeys(evalId);
    }
  };

  return (
    <Select
      value={groupBy ? KEY_PREFIX + groupBy : 'none'}
      onValueChange={(value) =>
        setGroupBy(value === 'none' ? null : value.slice(KEY_PREFIX.length))
      }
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
        <SelectItem value="none">None</SelectItem>
        {keys.map((key) => (
          <SelectItem key={key} value={KEY_PREFIX + key}>
            {key}
          </SelectItem>
        ))}
        {metadataKeysLoading && (
          <SelectItem value="loading" disabled>
            Loading metadata keys…
          </SelectItem>
        )}
        {!metadataKeysLoading && keys.length === 0 && (
          <SelectItem value="empty" disabled>
            {metadataKeysError ? 'Could not load metadata keys' : 'No metadata keys in this eval'}
          </SelectItem>
        )}
      </SelectContent>
    </Select>
  );
}
