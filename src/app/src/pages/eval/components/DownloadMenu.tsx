import React from 'react';

import { Button } from '@app/components/ui/button';
import { Card, CardContent } from '@app/components/ui/card';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@app/components/ui/dialog';
import { DropdownMenuItem, DropdownMenuItemIcon } from '@app/components/ui/dropdown-menu';
import { callApi } from '@app/utils/api';
import invariant from '@promptfoo/util/invariant';
import { removeEmpty } from '@promptfoo/util/objectUtils';
import * as yaml from 'js-yaml';
import { CheckCircle, Copy, Download } from 'lucide-react';
import { DownloadFormat, downloadBlob, useDownloadEval } from '../../../hooks/useDownloadEval';
import { useToast } from '../../../hooks/useToast';
import { toPortableConfig } from '../../../utils/portableConfig';
import {
  unsavedRatings,
  useResultsViewSettingsStore,
  useTableStore as useResultsViewStore,
} from './store';
import type { EvaluateTable, EvaluateTableRow, UnifiedConfig } from '@promptfoo/types';

interface DownloadMenuItemProps {
  onClick: () => void;
}

/**
 * Menu item that triggers the download dialog.
 */
export function DownloadMenuItem({ onClick }: DownloadMenuItemProps) {
  return (
    <DropdownMenuItem onSelect={onClick}>
      <DropdownMenuItemIcon>
        <Download className="size-4" />
      </DropdownMenuItemIcon>
      Download
    </DropdownMenuItem>
  );
}

interface CommandBlockProps {
  fileName: string;
  helpText?: string;
  isDownloaded: boolean;
  onCopy: (commandText: string) => void;
}

function CommandBlock({ fileName, helpText, isDownloaded, onCopy }: CommandBlockProps) {
  const commandText = `promptfoo eval -c ${fileName}`;

  return (
    <div className="mt-4 p-4 bg-black/[0.02] dark:bg-white/[0.02] border border-black/[0.08] dark:border-white/[0.08] rounded-lg">
      {helpText && (
        <div className="flex items-center justify-between mb-3">
          <span className="text-sm font-medium text-muted-foreground">{helpText}</span>
          {isDownloaded && (
            <div className="flex items-center">
              <CheckCircle className="size-4 text-emerald-500 mr-1" />
              <span className="text-sm font-medium text-emerald-500">Downloaded</span>
            </div>
          )}
        </div>
      )}
      <div className="flex flex-col items-stretch gap-2 rounded-md border border-black/15 bg-white/80 p-3 dark:border-white/15 dark:bg-black/40 sm:flex-row sm:items-center">
        <code className="flex-1 font-mono text-sm font-medium">{commandText}</code>
        <button
          type="button"
          onClick={() => onCopy(commandText)}
          className="self-end rounded p-1 text-primary transition-colors hover:bg-primary/15 sm:ml-2 sm:self-auto"
          aria-label="Copy command"
        >
          <Copy className="size-4" />
        </button>
      </div>
    </div>
  );
}

interface DownloadDialogProps {
  open: boolean;
  onClose: () => void;
}

function hasFailedOutput(row: EvaluateTableRow): boolean {
  return row.outputs.some((output) => output?.pass === false);
}

/**
 * Dialog that lets users export evaluation data (configuration files, table exports, and advanced formats),
 * copy related CLI commands, and track downloaded files.
 */
export function DownloadDialog({ open, onClose }: DownloadDialogProps) {
  const { table, config, evalId, totalResultsCount } = useResultsViewStore();
  const partial = table?.body && table.body.length < totalResultsCount;
  const [loadingTable, setLoadingTable] = React.useState(false);
  const [downloadedFiles, setDownloadedFiles] = React.useState<Set<string>>(new Set());
  const { showToast } = useToast();

  // Use the new hooks for CSV and JSON downloads
  const { download: downloadCsvApi, isLoading: isLoadingCsv } = useDownloadEval(DownloadFormat.CSV);
  const { download: downloadJsonApi, isLoading: isLoadingJson } = useDownloadEval(
    DownloadFormat.JSON,
  );

  const openDownloadDialog = (blob: Blob, downloadName: string) => {
    downloadBlob(blob, downloadName);
    setDownloadedFiles((prev) => new Set([...prev, downloadName]));
  };

  const handleClose = () => {
    onClose();
    // Reset download states when dialog is closed
    setDownloadedFiles(new Set());
  };

  const copyToClipboard = (text: string) => {
    navigator.clipboard
      .writeText(text)
      .then(() => {
        showToast('Command copied to clipboard', 'success');
      })
      .catch((err) => {
        console.error('Failed to copy text: ', err);
        showToast('Failed to copy command', 'error');
      });
  };

  /**
   * Helper function to download YAML configuration
   * @param configToDownload Configuration object to download
   * @param fileName Name of the downloaded file
   * @param successMessage Message to show in the success toast
   * @param options Additional options (skipInvalid for yaml.dump)
   */
  const downloadYamlConfig = (
    configToDownload: Partial<UnifiedConfig>,
    fileName: string,
    successMessage: string,
    options: { skipInvalid?: boolean } = {},
  ) => {
    const schemaLine = '# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json\n';

    // Clean top-level empty properties
    const cleanConfig = removeEmpty(toPortableConfig(configToDownload));

    // Convert to YAML
    const configData = yaml.dump(cleanConfig, options);

    // Create the blob and download
    const mimeType = 'text/yaml;charset=utf-8';
    const blob = new Blob([schemaLine + configData], { type: mimeType });
    openDownloadDialog(blob, fileName);
    showToast(successMessage, 'success');
    // No longer closing the dialog after download
  };

  const getFilename = (suffix: string): string => {
    invariant(evalId, 'evalId is required for file downloads');

    return `${evalId}-${suffix}`;
  };

  const downloadConfig = () => {
    if (!evalId || !config) {
      showToast('No evaluation ID or configuration available', 'error');
      return;
    }
    const fileName = getFilename('config.yaml');
    downloadYamlConfig(config, fileName, 'Configuration downloaded successfully');
  };

  const exportTable = async (save: (data: EvaluateTable) => void) => {
    if (!table || !evalId) {
      showToast('No evaluation results available', 'error');
      return;
    }
    if (!partial) {
      save(table);
      return;
    }

    // The JSON export returns the complete table without changing the viewer's page or filters.
    const params = new URLSearchParams({ format: 'json' });
    for (const id of useResultsViewSettingsStore.getState().comparisonEvalIds) {
      params.append('comparisonEvalIds', id);
    }
    setLoadingTable(true);
    try {
      // Snapshot before fetching: a pending save may finish while the export is in flight.
      // The same comparison can appear twice. Ratings belong to the individual column.
      const edits = new Map(
        table.body.map(({ testIdx, outputs }) => [
          testIdx,
          outputs.map((output) => (unsavedRatings.has(output) ? output : null)),
        ]),
      );
      const response = await callApi(`/eval/${evalId}/table?${params}`);
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const fullTable: EvaluateTable = await response.json();
      for (const row of fullTable.body) {
        edits.get(row.testIdx)?.forEach((edit, index) => {
          const output = row.outputs[index];
          if (edit && output && edit.id === output.id) {
            output.pass = edit.pass;
            output.score = edit.score;
            output.gradingResult = edit.gradingResult;
          }
        });
      }
      save(fullTable);
    } catch (error) {
      showToast(
        `Failed to export results: ${error instanceof Error ? error.message : error}`,
        'error',
      );
    } finally {
      setLoadingTable(false);
    }
  };

  const downloadFailedTestsConfig = (table: EvaluateTable) => {
    if (!config) {
      showToast('No configuration available', 'error');
      return;
    }

    // Find the failed tests
    const failedTests = table.body.filter(hasFailedOutput).map((row) => row.test);

    if (failedTests.length === 0) {
      showToast('No failed tests found', 'info');
      return;
    }

    // Create a modified copy of the config with only failed tests
    const configCopy = { ...config, tests: failedTests };

    // Create the file name
    const fileName = getFilename('failed-tests.yaml');

    downloadYamlConfig(
      configCopy,
      fileName,
      `Downloaded config with ${failedTests.length} failed tests`,
      { skipInvalid: true },
    );
  };

  const downloadDpoJson = (table: EvaluateTable) => {
    const formattedData = table.body.map((row) => ({
      chosen: row.outputs.filter((output) => output?.pass).map((output) => output!.text),
      rejected: row.outputs.filter((output) => output && !output.pass).map((output) => output.text),
      vars: row.test.vars,
      providers: table.head.prompts.map((prompt) => prompt.provider),
      prompts: table.head.prompts.map((prompt) => prompt.label || prompt.display || prompt.raw),
    }));
    const blob = new Blob([JSON.stringify(formattedData, null, 2)], { type: 'application/json' });
    openDownloadDialog(blob, getFilename('dpo.json'));
    handleClose();
  };

  const downloadResults = async (download: (evalId: string) => Promise<void>) => {
    if (!evalId) {
      showToast('No evaluation ID', 'error');
      return;
    }
    try {
      await download(evalId);
    } catch {
      // Error is already handled by the hook
    }
  };

  const downloadHumanEvalTestCases = (table: EvaluateTable) => {
    const humanEvalCases = table.body
      .filter((row) => row.outputs.some((output) => output != null))
      .map((row) => ({
        vars: {
          ...row.test.vars,
          output: row.outputs[0]?.text.includes('---')
            ? row.outputs[0]!.text.split('---\n')[1]
            : (row.outputs[0]?.text ?? ''),
          redteamFinalPrompt: row.outputs[0]?.metadata?.redteamFinalPrompt,
          ...(row.outputs[0]?.gradingResult?.comment
            ? { comment: row.outputs[0]!.gradingResult!.comment }
            : {}),
        },
        assert: [
          {
            type: 'javascript',
            value: `${row.outputs[0]?.pass ? '' : '!'}JSON.parse(output).pass`,
          },
        ],
        metadata: row.test.metadata,
      }));

    const yamlContent = yaml.dump(humanEvalCases);
    const blob = new Blob([yamlContent], { type: 'application/x-yaml' });
    openDownloadDialog(blob, getFilename('human-eval-cases.yaml'));
    handleClose();
  };

  const downloadBurpPayloads = (table: EvaluateTable) => {
    if (!config?.redteam) {
      showToast('No redteam config', 'error');
      return;
    }

    const varName = config.redteam.injectVar || 'prompt';
    const payloads = table.body
      .map((row) => {
        const vars = row.test.vars as Record<string, unknown>;
        return String(vars?.[varName] || '');
      })
      .filter(Boolean)
      .map((input) => {
        const jsonEscaped = JSON.stringify(input).slice(1, -1); // Remove surrounding quotes
        return encodeURIComponent(jsonEscaped);
      });

    const uniquePayloads = [...new Set(payloads)];

    const content = uniquePayloads.join('\n');
    const blob = new Blob([content], { type: 'text/plain' });
    openDownloadDialog(blob, getFilename('burp-payloads.burp'));
    handleClose();
  };

  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && handleClose()}>
      <DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="text-xl font-semibold">Download Options</DialogTitle>
        </DialogHeader>
        <div className="space-y-6 py-4">
          {/* Configuration Files Section */}
          <Card className="border border-border">
            <CardContent className="p-6">
              <h3 className="text-lg font-semibold mb-4">Configuration Files</h3>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="h-full">
                  <p className="text-sm text-muted-foreground mb-4">
                    Complete configuration file for this evaluation
                  </p>
                  <Button onClick={downloadConfig} className="w-full mb-2">
                    <Download className="size-4 mr-2" />
                    Download YAML Config
                  </Button>
                  {evalId && (
                    <CommandBlock
                      fileName={getFilename('config.yaml')}
                      helpText="Run this command to execute the eval again:"
                      isDownloaded={downloadedFiles.has(getFilename('config.yaml'))}
                      onCopy={copyToClipboard}
                    />
                  )}
                </div>

                <div className="h-full">
                  <p className="text-sm text-muted-foreground mb-4">
                    Configuration with only failed tests for focused debugging
                  </p>
                  <Button
                    onClick={() => exportTable(downloadFailedTestsConfig)}
                    variant="outline"
                    className="w-full mb-2"
                    disabled={loadingTable || (!partial && !table?.body?.some(hasFailedOutput))}
                  >
                    <Download className="size-4 mr-2" />
                    Download Failed Tests
                  </Button>
                  {evalId && (
                    <CommandBlock
                      fileName={getFilename('failed-tests.yaml')}
                      helpText="Run this command to re-run just the failed tests:"
                      isDownloaded={downloadedFiles.has(getFilename('failed-tests.yaml'))}
                      onCopy={copyToClipboard}
                    />
                  )}
                </div>
              </div>
            </CardContent>
          </Card>

          {/* Table Data Section */}
          <Card className="border border-border">
            <CardContent className="p-6">
              <h3 className="text-lg font-semibold mb-2">Export Results</h3>
              <p className="text-sm text-muted-foreground mb-6">
                Export evaluation results in standard formats for further analysis or reporting.
              </p>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <Button
                  onClick={() => downloadResults(downloadCsvApi)}
                  variant="outline"
                  className="h-12"
                  disabled={isLoadingCsv}
                >
                  <Download className="size-4 mr-2" />
                  {isLoadingCsv ? 'Downloading...' : 'Download Results CSV'}
                </Button>

                <Button
                  onClick={() => downloadResults(downloadJsonApi)}
                  variant="outline"
                  className="h-12"
                  disabled={isLoadingJson}
                >
                  <Download className="size-4 mr-2" />
                  {isLoadingJson ? 'Downloading...' : 'Download Results JSON'}
                </Button>
              </div>
            </CardContent>
          </Card>

          {/* Advanced Options Section */}
          <Card className="border border-border">
            <CardContent className="p-6">
              <h3 className="text-lg font-semibold mb-2">Advanced Exports</h3>
              <p className="text-sm text-muted-foreground mb-6">
                Specialized formats for security testing, machine learning training, and human
                evaluation workflows.
              </p>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <Button
                  disabled={loadingTable}
                  onClick={() => exportTable(downloadBurpPayloads)}
                  variant="outline"
                  className="h-12"
                >
                  <Download className="size-4 mr-2" />
                  Burp Payloads
                </Button>

                <Button
                  disabled={loadingTable}
                  onClick={() => exportTable(downloadDpoJson)}
                  variant="outline"
                  className="h-12"
                >
                  <Download className="size-4 mr-2" />
                  DPO JSON
                </Button>

                <Button
                  disabled={loadingTable}
                  onClick={() => exportTable(downloadHumanEvalTestCases)}
                  variant="outline"
                  className="h-12"
                >
                  <Download className="size-4 mr-2" />
                  Human Eval YAML
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      </DialogContent>
    </Dialog>
  );
}
