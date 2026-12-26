import { Button } from '@app/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@app/components/ui/dialog';
import { FileIcon, FolderIcon } from '@app/components/ui/icons';
import { getIssueFilePath, isCriticalSeverity } from '../utils';

import type { ScanPath, ScanResult } from '../ModelAudit.types';

export interface ScannedFilesDialogProps {
  scanResults: ScanResult;
  paths: Pick<ScanPath, 'path' | 'type'>[];
}

export default function ScannedFilesDialog(props: ScannedFilesDialogProps) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="ghost" size="sm">
          <FileIcon className="size-4 mr-1.5" />
          Files
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-3xl max-h-[80vh]">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <FileIcon className="size-5" />
            <DialogTitle>Scanned Files</DialogTitle>
          </div>
        </DialogHeader>

        <ScannedFiles {...props} />

        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">Close</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// Only count issues per file once the dialog content mounts.
function ScannedFiles({ scanResults, paths }: ScannedFilesDialogProps) {
  const counts = new Map<string, { critical: number; warning: number }>();
  for (const issue of scanResults.issues ?? []) {
    const file = getIssueFilePath(issue);
    const count = counts.get(file) ?? { critical: 0, warning: 0 };
    if (isCriticalSeverity(issue.severity)) {
      count.critical++;
    } else if (issue.severity === 'warning') {
      count.warning++;
    }
    counts.set(file, count);
  }

  return (
    <div className="overflow-y-auto">
      {scanResults.scannedFilesList && scanResults.scannedFilesList.length > 0 ? (
        <div>
          <p className="text-sm text-muted-foreground mb-4">
            Total: {scanResults.scannedFilesList.length} files scanned
          </p>
          <div className="space-y-1 max-h-96 overflow-y-auto border border-border rounded-lg">
            {scanResults.scannedFilesList.map((file, index) => {
              const { critical = 0, warning = 0 } = counts.get(file) ?? {};

              return (
                <div
                  key={index}
                  className="flex items-start gap-3 px-4 py-2 hover:bg-muted/50 border-b border-border last:border-b-0"
                >
                  <FileIcon className="size-4 mt-0.5 shrink-0 text-muted-foreground" />
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium truncate">{file.split('/').pop()}</p>
                    <div className="flex items-center gap-2 mt-0.5">
                      <p className="text-xs font-mono text-muted-foreground truncate">{file}</p>
                      {critical + warning > 0 && (
                        <span className="text-xs text-muted-foreground">
                          • {critical > 0 && `${critical} critical`}
                          {critical > 0 && warning > 0 && ', '}
                          {warning > 0 && `${warning} warning${warning === 1 ? '' : 's'}`}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="py-6">
          {paths.length > 0 ? (
            <>
              <p className="text-sm font-semibold mb-3">Scanned Paths:</p>
              <div className="space-y-1 border border-border rounded-lg">
                {paths.map((path, index) => (
                  <div
                    key={index}
                    className="flex items-center gap-3 px-4 py-2 hover:bg-muted/50 border-b border-border last:border-b-0"
                  >
                    {path.type === 'directory' ? (
                      <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <FileIcon className="size-4 shrink-0 text-muted-foreground" />
                    )}
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-mono truncate">{path.path}</p>
                      <p className="text-xs text-muted-foreground">{path.type}</p>
                    </div>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <p className="text-center text-muted-foreground">No scan results available</p>
          )}
        </div>
      )}
    </div>
  );
}
