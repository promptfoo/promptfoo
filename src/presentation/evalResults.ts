import logger from '../logger';
import invariant from '../util/invariant';
import { getActualPrompt } from '../util/providerResponse';
import { buildTableRows, sessionFromMetadata } from './evalTableCells';

import type { EvaluateResult, EvaluateTable, ResultsFile, Vars } from '../types/index';

function displayVariables(result: EvaluateResult) {
  const vars: Vars = Object.assign(Object.create(null), result.vars);
  const actualPrompt =
    getActualPrompt(result.response) || (result.metadata?.redteamFinalPrompt as string);
  if (actualPrompt && result.prompt?.raw !== '[prompt stripped]') {
    // Without an injection variable, prefer the sole input or the first populated prompt field.
    const keys = Object.keys(vars);
    const key =
      keys.length === 1 ? keys[0] : ['prompt', 'query', 'question'].find((name) => vars[name]);
    if (key && key !== 'harmCategory' && key !== 'sessionId' && vars[key] !== '[prompt stripped]') {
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
  const rawPersistedVars = eval_.vars;
  if (rawPersistedVars !== undefined && !Array.isArray(rawPersistedVars)) {
    logger.warn(
      `[convertResultsToTable] eval.vars is ${typeof rawPersistedVars}, not string[]; falling back to alphabetical ordering`,
    );
  }
  const varsForHeader = new Set<string>(Array.isArray(rawPersistedVars) ? rawPersistedVars : []);
  const persistedVars = Array.from(varsForHeader);
  const varValuesForRow = new Map<number, Vars>();

  for (const result of results.results) {
    const vars = displayVariables(result);
    for (const varName of Object.keys(vars)) {
      varsForHeader.add(varName);
    }

    if (sessionFromMetadata(result)) {
      varsForHeader.add('sessionId');
    }

    invariant(result.promptId, 'Prompt ID is required');
    const existing = varValuesForRow.get(result.testIdx);
    if (existing) {
      Object.assign(existing, vars);
    } else {
      varValuesForRow.set(result.testIdx, vars);
    }
  }

  // Set insertion order keeps the persisted prefix before runtime/display-only columns.
  // Legacy result payloads do not have a persisted prefix, so all columns are sorted.
  const additionalVars = [...varsForHeader].slice(persistedVars.length).sort();
  const orderedVars = [...persistedVars, ...additionalVars];
  const rows = buildTableRows(results.results, orderedVars, eval_.prompts.length, {
    display: varValuesForRow,
    pendingHeaders: true,
  });
  return {
    head: { prompts: eval_.prompts, vars: orderedVars },
    body: [...rows.values()].sort((left, right) => left.testIdx - right.testIdx),
  };
}
