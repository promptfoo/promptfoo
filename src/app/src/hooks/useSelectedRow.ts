import { useEffect, useRef, useState } from 'react';

import { useSearchParams } from 'react-router';

// Resolve the URL prefix once the row is available. From then on use the
// full ID so reordering cannot change the selection or reopen a closed dialog.
export function useSelectedRow<T extends { id: string }>(rows: T[], missing: 'retain' | 'clear') {
  const [params] = useSearchParams();
  const prefix = params.get('id');
  const handled = useRef<string | null>(null);
  const [id, select] = useState<string | null>(null);
  const selected = id === null ? undefined : rows.find((row) => row.id === id);
  useEffect(() => {
    if (id && !selected && missing === 'clear') {
      select(null);
    }
    if (prefix !== handled.current) {
      const match = prefix && rows.find((row) => row.id.startsWith(prefix));
      handled.current = match ? prefix : null;
      if (match) {
        select(match.id);
      }
    }
  }, [rows, prefix, id, selected, missing]);
  return [selected, select] as const;
}
