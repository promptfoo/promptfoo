import { useCallback, useState } from 'react';

import { type DownloadFormat, downloadResultsFile } from '../utils/api/downloads';
import { downloadBlob } from '../utils/downloadBlob';
import { useToast } from './useToast';

export function useDownloadEval(format: DownloadFormat) {
  const [isLoading, setIsLoading] = useState(false);
  const { showToast } = useToast();

  const download = useCallback(
    async (evalId: string | null) => {
      if (!evalId) {
        showToast('No evaluation ID', 'error');
        return;
      }

      setIsLoading(true);
      try {
        const blob = await downloadResultsFile(evalId, format);
        downloadBlob(blob, `${evalId}.${format}`);
        showToast(`${format.toUpperCase()} downloaded successfully`, 'success');
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'Unknown error';
        showToast(`Failed to download ${format.toUpperCase()}: ${reason}`, 'error');
      } finally {
        setIsLoading(false);
      }
    },
    [format, showToast],
  );

  return { download, isLoading };
}
