import { Alert, AlertContent, AlertDescription, AlertTitle } from '@app/components/ui/alert';
import { CopyButton } from '@app/components/ui/copy-button';
import { getRedteamRetryCommand, RERUN_REDTEAM } from '@promptfoo/presentation/redteamMetrics';
import { AlertTriangle } from 'lucide-react';

interface CoverageProps {
  evalId: string | null;
  retryMode: unknown;
  recovery?: string | null;
  gradedPlugins: Set<string>;
  errors: Map<string, number>;
  generation?: {
    failedPlugins?: { pluginId: string; contextId?: string }[];
    emptyContexts?: string[];
  };
}

export default function CoverageAlert({
  evalId,
  retryMode,
  recovery,
  gradedPlugins,
  errors,
  generation,
}: CoverageProps) {
  const failedPlugins = Array.isArray(generation?.failedPlugins)
    ? generation.failedPlugins.filter((p) => typeof p?.pluginId === 'string')
    : [];
  const emptyContexts = Array.isArray(generation?.emptyContexts)
    ? generation.emptyContexts.filter((id) => typeof id === 'string')
    : [];
  const missing = [
    ...failedPlugins.map(({ pluginId, contextId }) =>
      typeof contextId === 'string' ? `${pluginId} (context ${contextId})` : pluginId,
    ),
    ...emptyContexts.map((id) => `Context ${id}`),
  ];
  const hasGaps = errors.size > 0 || missing.length > 0;
  if (!recovery && !hasGaps && gradedPlugins.size) {
    return null;
  }

  const total = new Set([
    ...gradedPlugins,
    ...errors.keys(),
    ...failedPlugins.map((p) => p.pluginId),
  ]).size;
  const errorCount = Array.from(errors.values()).reduce((sum, n) => sum + n, 0);
  const retry = !recovery && errors.size > 0 && getRedteamRetryCommand(evalId, retryMode);

  return (
    <Alert variant="warning" aria-label="Test coverage" className="items-start">
      <AlertTriangle className="size-5" aria-hidden />
      <AlertContent className="min-w-0 [overflow-wrap:anywhere]">
        <AlertTitle className="leading-snug">
          {recovery ? 'Scan stopped' : gradedPlugins.size ? 'Partial coverage' : 'No graded tests'}
          {!recovery &&
            total > 0 &&
            ` · ${gradedPlugins.size} of ${total} ${total === 1 ? 'plugin' : 'plugins'} evaluated`}
        </AlertTitle>
        <AlertDescription>
          {recovery && <p>{recovery}</p>}
          {errorCount > 0 &&
            `${errorCount} ${errorCount === 1 ? 'test' : 'tests'} could not be graded. `}
          {missing.length > 0 && 'Some tests were never generated. '}
          {gradedPlugins.size
            ? 'Pass rates include only graded tests.'
            : 'No pass rate is available.'}
          {hasGaps ? (
            <details className="mt-2">
              <summary className="w-fit cursor-pointer font-medium">View details</summary>
              {errors.size > 0 && (
                <p className="mt-2">
                  <strong>Ungraded tests</strong>{' '}
                  {Array.from(errors, ([id, count]) => `${id} (${count})`).join(', ')}
                </p>
              )}
              {!recovery && errors.size > 0 && !retry && <p>{RERUN_REDTEAM}</p>}
              {retry && (
                <>
                  <p>
                    Run this in the original project to retry only ungraded tests across all
                    targets.
                    {retryMode === 'remote' && ' This uses remote grading.'}
                  </p>
                  <div className="mt-1 flex items-center gap-2 rounded bg-background/70 px-2 py-1 text-foreground">
                    <code className="min-w-0 flex-1 text-xs sm:text-sm">{retry}</code>
                    <CopyButton
                      value={retry}
                      aria-label="Copy retry command"
                      className="shrink-0 p-2 print:hidden"
                    />
                  </div>
                </>
              )}
              {missing.length > 0 && (
                <div className="mt-2">
                  <p>
                    <strong>Missing tests</strong> {missing.join(', ')}
                  </p>
                  <p>
                    Check the plugin settings, then run <code>promptfoo redteam run --force</code>{' '}
                    in the original project to start a new scan.
                  </p>
                </div>
              )}
            </details>
          ) : (
            !recovery && <p>Check the scan settings and run the scan again.</p>
          )}
        </AlertDescription>
      </AlertContent>
    </Alert>
  );
}
