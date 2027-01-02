import { useState } from 'react';

import { Button } from '@app/components/ui/button';
import { Checkbox } from '@app/components/ui/checkbox';
import { downloadBlob } from '@app/hooks/useDownloadEval';
import { useToast } from '@app/hooks/useToast';
import { downloadResultsCsv } from '@app/utils/api/downloads';
import { parse } from 'csv-parse/browser/esm/sync';
import { stringify } from 'csv-stringify/browser/esm/sync';

export function CsvColumnPicker({ evalId }: { evalId: string }) {
  const { showToast } = useToast();
  const [loading, setLoading] = useState(false);
  const [source, setSource] = useState<{ csv: string; headers: string[] }>();
  const [selected, setSelected] = useState<boolean[]>([]);

  async function loadColumns() {
    setLoading(true);
    try {
      // The export includes metric columns that may not appear on the current results page.
      const blob = await downloadResultsCsv(evalId);
      const csv = await blob.text();
      const [headers]: string[][] = parse(csv, { bom: true, to: 1 });
      if (!headers?.length) {
        throw new Error('No columns found');
      }
      setSelected(headers.map(() => true));
      setSource({ csv, headers });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      showToast(`Failed to load CSV columns: ${message}`, 'error');
    } finally {
      setLoading(false);
    }
  }

  if (!source) {
    return (
      <Button variant="link" className="mt-2 px-0" disabled={loading} onClick={loadColumns}>
        {loading ? 'Loading columns...' : 'Choose CSV columns'}
      </Button>
    );
  }

  const anySelected = selected.some(Boolean);

  const download = () => {
    try {
      // Repeated headers such as Status and Score belong to different prompts.
      const rows: string[][] = parse(source.csv, {
        bom: true,
        on_record: (row: string[]) => row.filter((_, index) => selected[index]),
      });
      // A single empty cell must survive readers that skip blank lines.
      const csv = stringify(rows, { quoted_empty: true });
      downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `${evalId}.csv`);
      setSource(undefined);
      showToast('CSV downloaded successfully', 'success');
    } catch {
      showToast('Failed to export selected CSV columns', 'error');
    }
  };

  return (
    <fieldset className="mt-4 min-w-0 space-y-3">
      <legend className="text-sm font-medium">CSV columns</legend>
      <p className="text-sm text-muted-foreground">
        Columns are filtered in your browser from the full CSV.
      </p>
      <Button
        variant="link"
        size="sm"
        className="px-0"
        onClick={() => setSelected(selected.map(() => !anySelected))}
      >
        {anySelected ? 'Clear all' : 'Select all'}
      </Button>
      <div className="max-h-48 space-y-2 overflow-y-auto">
        {source.headers.map((header, index) => (
          <label key={index} className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={selected[index]}
              onCheckedChange={(checked) =>
                setSelected((previous) =>
                  previous.map((value, i) => (i === index ? checked === true : value)),
                )
              }
            />
            <span className="truncate" title={header}>
              {index + 1}. {header}
            </span>
          </label>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button disabled={!anySelected} onClick={download}>
          Download selected columns
        </Button>
        <Button variant="outline" onClick={() => setSource(undefined)}>
          Cancel
        </Button>
      </div>
    </fieldset>
  );
}
