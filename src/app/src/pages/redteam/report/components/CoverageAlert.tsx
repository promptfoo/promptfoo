import { Alert, AlertContent, AlertDescription, AlertTitle } from '@app/components/ui/alert';
import { CopyButton } from '@app/components/ui/copy-button';
import { getRedteamRetryCommand } from '@promptfoo/presentation/redteamMetrics';
import { AlertTriangle } from 'lucide-react';

interface CoverageProps {
  evalId: string | null;
  remote: boolean;
  gradedPlugins: Set<string>;
  errors: Map<string, number>;
  generation?: {
    failedPlugins?: { pluginId: string; contextId?: string }[];
    emptyContexts?: string[];
  };
}

export default function CoverageAlert({
  evalId,
  remote,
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
  const missing = failedPlugins.length > 0 || emptyContexts.length > 0;
  if (!errors.size && !missing && gradedPlugins.size) {
    return null;
  }

  const total = new Set([
    ...gradedPlugins,
    ...errors.keys(),
    ...failedPlugins.map((p) => p.pluginId),
  ]).size;
  const errorCount = Array.from(errors.values()).reduce((sum, n) => sum + n, 0);
  const retry = getRedteamRetryCommand(evalId, remote);

  return (
    <Alert variant="warning" className="items-start">
      <AlertTriangle className="size-5" aria-hidden />
      <AlertContent className="min-w-0 [overflow-wrap:anywhere]">
        <AlertTitle className="leading-snug">
          {gradedPlugins.size ? 'Partial coverage' : 'No graded tests'}
          {total > 0 &&
            ` · ${gradedPlugins.size} of ${total} ${total === 1 ? 'plugin' : 'plugins'} evaluated`}
        </AlertTitle>
        <AlertDescription>
          {errorCount > 0 &&
            `${errorCount} ${errorCount === 1 ? 'test' : 'tests'} could not be graded. `}
          {missing && 'Some tests were never generated. '}
          {gradedPlugins.size
            ? 'Pass rates include only graded tests.'
            : 'No pass rate is available.'}
          {total || emptyContexts.length ? (
            <details className="mt-2">
              <summary className="w-fit cursor-pointer font-medium">View details</summary>
              {errors.size > 0 && (
                <div className="mt-2 space-y-1">
                  <p className="font-medium">Ungraded tests</p>
                  <ul className="list-inside list-disc">
                    {Array.from(errors, ([id, count]) => (
                      <li key={id}>
                        {id} ({count})
                      </li>
                    ))}
                  </ul>
                  {retry && (
                    <>
                      <p>
                        Run this in the original project to retry ungraded tests across all targets.
                        Graded results stay unchanged.
                        {remote && ' This command uses remote grading.'}
                      </p>
                      <div className="flex items-center gap-2 rounded bg-background/70 px-2 py-1 text-foreground">
                        <code className="min-w-0 flex-1">{retry}</code>
                        <CopyButton
                          value={retry}
                          aria-label="Copy retry command"
                          className="shrink-0 p-2 print:hidden"
                        />
                      </div>
                    </>
                  )}
                </div>
              )}
              {missing && (
                <div className="mt-2 space-y-1">
                  <p className="font-medium">Missing tests</p>
                  <ul className="list-inside list-disc">
                    {failedPlugins.map(({ pluginId, contextId }, index) => (
                      <li key={`${pluginId}-${contextId}-${index}`}>
                        {pluginId}
                        {contextId && ` (context ${contextId})`}
                      </li>
                    ))}
                    {emptyContexts.map((id) => (
                      <li key={id}>Context {id}</li>
                    ))}
                  </ul>
                  <p>
                    Check the plugin settings and run a new scan with{' '}
                    <code>promptfoo redteam run --force</code> in the original project.
                  </p>
                </div>
              )}
            </details>
          ) : (
            <p>Check the scan settings and run the scan again.</p>
          )}
        </AlertDescription>
      </AlertContent>
    </Alert>
  );
}
