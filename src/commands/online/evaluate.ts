import path from 'node:path';

import { z } from 'zod';
import { evaluateWithSource } from '../../evaluate';
import { type GradingResult, ResultFailureReason, TestCaseSchema } from '../../types/index';
import { readConfig } from '../../util/config/load';
import { maybeLoadFromExternalFile } from '../../util/file';
import { localFilePath } from '../../util/functions/loadFunction';

import type { CapturedTurn } from './store';

const GradingSchema = TestCaseSchema.pick({
  assert: true,
  options: true,
  threshold: true,
  vars: true,
});

/** Only an explicitly selected, trusted grading configuration can supply executable assertions. */
export async function loadOnlineConfig(configPath: string) {
  const config = await readConfig(path.resolve(configPath));
  const basePath = config.basePath ?? path.dirname(path.resolve(configPath));
  const defaultTest =
    typeof config.defaultTest === 'string' && config.defaultTest.startsWith('file://')
      ? await maybeLoadFromExternalFile(
          `file://${path.resolve(basePath, localFilePath(config.defaultTest))}`,
        )
      : config.defaultTest;
  const grading = GradingSchema.safeParse(defaultTest ?? {});
  if (!grading.success) {
    throw new Error(`Invalid defaultTest in ${configPath}:\n${z.prettifyError(grading.error)}`);
  }
  if (!grading.data.assert?.length) {
    throw new Error(`${configPath} must list at least one assertion under defaultTest.assert`);
  }
  return {
    grading: grading.data,
    env: config.env,
    description: config.description ?? 'Online agent turns',
    basePath,
  };
}

/** Matchers tag a judge that could not answer. That is not a verdict on the turn. */
function graderFailed(result?: GradingResult | null): boolean {
  return Boolean(result?.metadata?.graderError || result?.componentResults?.some(graderFailed));
}

/**
 * Grade captured turns, keyed by event id, as one eval with one test per turn. `ungraded` holds
 * the turns that got no verdict because the provider or the judge failed.
 */
export async function gradeTurns(
  turns: Map<string, CapturedTurn>,
  config: Awaited<ReturnType<typeof loadOnlineConfig>>,
  signal?: AbortSignal,
) {
  const result = await evaluateWithSource(
    {
      description: config.description,
      basePath: config.basePath,
      env: config.env,
      prompts: ['{{input}}'],
      // Replays the captured reply of the row being graded, empty replies included.
      // It cannot re-run the agent.
      providers: [
        {
          id: () => 'online:captured-reply',
          callApi: async (_prompt, context) => {
            const turn = turns.get(context?.test?.metadata?.onlineEventId);
            return turn ? { output: turn.output } : { error: 'No captured reply for this row' };
          },
        },
      ],
      tests: [...turns]
        .sort(([, a], [, b]) => a.capturedAt.localeCompare(b.capturedAt))
        .map(([onlineEventId, { agent, sessionId, turnId, capturedAt, input }]) => ({
          ...config.grading,
          vars: { ...config.grading.vars, input },
          metadata: {
            online: true,
            onlineEventId,
            agent,
            sessionId,
            turnId,
            capturedAt,
            // The captured prompt is text, never a file reference, a list or a template.
            __promptfoo: { literalVars: ['input'] },
          },
        })),
      // Lets `promptfoo share` recognize an eval of private agent turns.
      metadata: { online: true },
      sharing: false,
      writeLatestResults: true,
    },
    { eventSource: 'online', cache: false, maxConcurrency: 1, abortSignal: signal, silent: true },
  );
  // A turn has one row unless the grading configuration repeats or expands it. Read the stored
  // rows: PROMPTFOO_STRIP_* settings remove the metadata and grading from an exported summary.
  const verdicts = new Map<string, boolean | 'ungraded'>();
  for (const row of await result.getResults()) {
    const id = row.metadata?.onlineEventId;
    const ungraded =
      row.failureReason === ResultFailureReason.ERROR || graderFailed(row.gradingResult);
    const previous = verdicts.get(id) ?? true;
    verdicts.set(id, ungraded || previous === 'ungraded' ? 'ungraded' : previous && row.success);
  }
  const ids = [...turns.keys()];
  return {
    evalId: result.id,
    passed: ids.filter((id) => verdicts.get(id) === true).length,
    failed: ids.filter((id) => verdicts.get(id) === false).length,
    ungraded: new Set(ids.filter((id) => typeof verdicts.get(id) !== 'boolean')),
  };
}
