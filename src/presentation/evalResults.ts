import logger from '../logger';
import invariant from '../util/invariant';
import { getActualPrompt } from '../util/providerResponse';
import { sessionFromMetadata, tableCell, tableVariables } from './evalTableCells';

import type {
  EvaluateResult,
  EvaluateTable,
  EvaluateTableRow,
  ResultsFile,
  Vars,
} from '../types/index';

function displayVariables(result: EvaluateResult) {
  const vars: Vars = Object.assign(Object.create(null), result.vars);
  const actualPrompt =
    getActualPrompt(result.response) || (result.metadata?.redteamFinalPrompt as string);
  if (actualPrompt) {
    // Without an injection variable, prefer the sole input or the first populated prompt field.
    const keys = Object.keys(vars);
    const key =
      keys.length === 1 ? keys[0] : ['prompt', 'query', 'question'].find((name) => vars[name]);
    if (key && key !== 'harmCategory' && key !== 'sessionId') {
      vars[key] = actualPrompt;
    }
  }

  const extra = result.response?.metadata?.transformDisplayVars as Vars | undefined;
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (!(key in vars)) {
      vars[key] = value;
    } else if (vars[key] !== value) {
      logger.debug(
        `[convertResultsToTable] transformDisplayVars key '${key}' collides with result.vars; preserving original value`,
      );
    }
  }
  return vars;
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
  const varValuesForRow = new Map<number, Vars>();

  const rowMap: Record<number, EvaluateTableRow> = {};
  for (const result of results.results) {
    const vars = displayVariables(result);
    for (const varName of Object.keys(vars)) {
      varsForHeader.add(varName);
    }

    // row.vars is reassigned later from `orderedVars`; initialize empty.
    const row = rowMap[result.testIdx] || {
      description: result.description || undefined,
      outputs: new Array(eval_.prompts.length),
      testIdx: result.testIdx,
      vars: [],
      test: result.testCase,
    };

    if (sessionFromMetadata(result)) {
      varsForHeader.add('sessionId');
    }

    invariant(result.promptId, 'Prompt ID is required');
    varValuesForRow.set(result.testIdx, { ...varValuesForRow.get(result.testIdx), ...vars });
    row.outputs[result.promptIdx] = tableCell(result);
    rowMap[result.testIdx] = row;
  }

  const rows = Object.values(rowMap);
  // Set insertion order keeps the persisted prefix before runtime/display-only columns.
  // Legacy result payloads do not have a persisted prefix, so all columns are sorted.
  const additionalVars = [...varsForHeader].slice(persistedVars.length).sort();
  const orderedVars = [...persistedVars, ...additionalVars];
  for (const row of rows) {
    row.vars = tableVariables(row, orderedVars, varValuesForRow.get(row.testIdx), 2);
  }

  return {
    head: {
      prompts: eval_.prompts,
      vars: orderedVars,
    },
    body: rows,
  };
}
