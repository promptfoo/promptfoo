import logger from '../logger';
import invariant from '../util/invariant';
import { getActualPrompt } from '../util/providerResponse';
import { getTableCellMedia, getTableCellText } from './evalTableCells';

import type {
  CompletedPrompt,
  EvaluateTable,
  EvaluateTableOutput,
  EvaluateTableRow,
  ResultsFile,
} from '../types/index';

/**
 * Drop prompt columns that no result populated and re-index each row's outputs
 * so `head.prompts` stays aligned with them. With test-level prompt filtering
 * (a test's `prompts` list), most (prompt, provider) columns can be empty for
 * every row, and keeping them renders a sparse table of mostly empty cells.
 * When every column is populated — the common case — the remap is the identity
 * and nothing changes. An empty result set keeps the original columns because
 * there is no evidence of what was executed.
 */
function compactPromptColumns(
  prompts: CompletedPrompt[],
  usedPromptIdx: Set<number>,
  rows: EvaluateTableRow[],
): CompletedPrompt[] {
  if (usedPromptIdx.size === 0 || usedPromptIdx.size >= prompts.length) {
    return prompts;
  }

  const remap = new Map<number, number>();
  const kept: CompletedPrompt[] = [];
  prompts.forEach((prompt, idx) => {
    if (usedPromptIdx.has(idx)) {
      remap.set(idx, kept.length);
      kept.push(prompt);
    }
  });

  for (const row of rows) {
    const compacted = new Array<EvaluateTableOutput>(kept.length);
    for (let idx = 0; idx < row.outputs.length; idx++) {
      const output = row.outputs[idx];
      const targetIdx = remap.get(idx);
      if (output !== undefined && targetIdx !== undefined) {
        compacted[targetIdx] = output;
      }
    }
    row.outputs = compacted;
  }

  return kept;
}

/** Convert version 4+ results to display rows and ordered variable columns. */
export function convertResultsToTable(eval_: ResultsFile): EvaluateTable {
  invariant(
    eval_.prompts,
    `Prompts are required in this version of the results file, this needs to be results file version >= 4, version: ${eval_.version}`,
  );
  const results = eval_.results;
  // Guard against malformed payloads where `vars` is present but not an array
  // (corrupt store, schema skew across server versions). Warn so the bad
  // writer is visible instead of silently rendering an alphabetized fallback.
  const rawPersistedVars = eval_.vars;
  if (rawPersistedVars !== undefined && !Array.isArray(rawPersistedVars)) {
    logger.warn(
      `[convertResultsToTable] eval.vars is ${typeof rawPersistedVars}, not string[]; falling back to alphabetical ordering`,
    );
  }
  // Dedup via Set construction. Persisted vars should already be unique
  // (Eval.setVars and the evaluator's Set guarantee this), but a corrupt
  // payload would otherwise render duplicate header columns and row cells.
  const varsForHeader = new Set<string>(Array.isArray(rawPersistedVars) ? rawPersistedVars : []);
  const persistedVars = Array.from(varsForHeader);
  const varValuesForRow = new Map<number, Record<string, string>>();

  const rowMap: Record<number, EvaluateTableRow> = {};
  const usedPromptIdx = new Set<number>();
  for (const result of results.results) {
    // vars
    for (const varName of Object.keys(result.vars || {})) {
      varsForHeader.add(varName);
    }

    usedPromptIdx.add(result.promptIdx);

    // row.vars is reassigned later from `orderedVars`; initialize empty.
    const row = rowMap[result.testIdx] || {
      description: result.description || undefined,
      outputs: [],
      vars: [],
      test: result.testCase,
    };

    // Get the actual prompt from response.prompt (provider-reported) or legacy redteamFinalPrompt
    // Check both result.response.metadata and result.metadata for legacy compatibility
    const actualPrompt =
      getActualPrompt(result.response) || (result.metadata?.redteamFinalPrompt as string);

    if (result.vars && actualPrompt) {
      const varKeys = Object.keys(result.vars);
      if (varKeys.length === 1 && varKeys[0] !== 'harmCategory') {
        result.vars[varKeys[0]] = actualPrompt;
      } else if (varKeys.length > 1) {
        // The injection variable is unavailable here; use the first populated prompt field.
        const targetKeys = ['prompt', 'query', 'question'];
        const keyToUpdate = targetKeys.find((key) => result.vars[key]);
        if (keyToUpdate) {
          result.vars[keyToUpdate] = actualPrompt;
        }
      }
    }

    // Copy sessionId from metadata to vars for display if not already present
    // Multi-turn strategies (IterativeMeta, Crescendo, etc.) store multiple sessionIds in metadata.sessionIds array
    // Single-turn strategies store a single sessionId in metadata.sessionId
    if (!result.vars?.sessionId) {
      const metadataSessionIds = result.metadata?.sessionIds;
      if (Array.isArray(metadataSessionIds) && metadataSessionIds.length > 0) {
        result.vars = result.vars || {};
        result.vars.sessionId = metadataSessionIds
          .filter((id) => id != null && id !== '')
          .map(String)
          .join('\n');
        varsForHeader.add('sessionId');
      } else if (result.metadata?.sessionId) {
        result.vars = result.vars || {};
        result.vars.sessionId = result.metadata.sessionId;
        varsForHeader.add('sessionId');
      }
    }

    // Copy transformDisplayVars from response metadata to vars for display
    // This handles layer mode where embeddedInjection is set at runtime, not in test case vars
    const transformDisplayVars = result.response?.metadata?.transformDisplayVars as
      | Record<string, string>
      | undefined;
    if (transformDisplayVars) {
      result.vars = result.vars || {};
      for (const [key, value] of Object.entries(transformDisplayVars)) {
        // Use `key in` so a legitimate falsy value (empty string, 0, false)
        // is not silently overwritten by the transform display value.
        if (!(key in result.vars)) {
          result.vars[key] = value;
          varsForHeader.add(key);
        } else if (result.vars[key] !== value) {
          // Leave a breadcrumb for users debugging a "missing" display var.
          logger.debug(
            `[convertResultsToTable] transformDisplayVars key '${key}' collides with result.vars; preserving original value`,
          );
        }
      }
    }

    varValuesForRow.set(result.testIdx, result.vars as Record<string, string>);
    rowMap[result.testIdx] = row;

    // format text
    const resultText = getTableCellText(result);

    row.outputs[result.promptIdx] = {
      id: result.id || `${result.testIdx}-${result.promptIdx}`,
      ...result,
      text: resultText || '',
      prompt: result.prompt.raw,
      provider: result.provider?.label || result.provider?.id || 'unknown provider',
      pass: result.success,
      failureReason: result.failureReason,
      cost: result.cost || 0,
      tokenUsage: result.tokenUsage,
      ...getTableCellMedia(result),
    };
    invariant(result.promptId, 'Prompt ID is required');

    row.testIdx = result.testIdx;
  }

  const rows = Object.values(rowMap);
  // Set insertion order keeps the persisted prefix before runtime/display-only columns.
  // Legacy result payloads do not have a persisted prefix, so all columns are sorted.
  const additionalVars = [...varsForHeader].slice(persistedVars.length).sort();
  const orderedVars =
    persistedVars.length > 0 ? [...persistedVars, ...additionalVars] : additionalVars;
  for (const row of rows) {
    row.vars = orderedVars.map((varName) => {
      const varValue = varValuesForRow.get(row.testIdx)?.[varName] ?? '';
      if (typeof varValue === 'string') {
        return varValue;
      }
      return JSON.stringify(varValue, null, 2);
    });
  }

  const prompts = compactPromptColumns(eval_.prompts, usedPromptIdx, rows);

  return {
    head: {
      prompts,
      vars: orderedVars,
    },
    body: rows,
  };
}
