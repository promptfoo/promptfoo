import logger from '../logger';
import invariant from '../util/invariant';
import { convertEvalResultToTableCell } from './evalTableCells';

import type {
  EvaluateResult,
  EvaluateTable,
  EvaluateTableOutput,
  EvaluateTableRow,
  ResultsFile,
  Vars,
} from '../types/index';

/** Historical prompt values can be structured JSON, including a literal toString field. */
export function promptText(value: unknown): string {
  if (value == null || (Array.isArray(value) && value.length === 0)) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

export function getExecutedPrompt(
  result: Pick<EvaluateResult | EvaluateTableOutput, 'prompt' | 'response' | 'metadata'>,
  mode: 'display' | 'replay' = 'display',
): string {
  const rawPrompt = typeof result.prompt === 'string' ? result.prompt : result.prompt?.raw;
  if (rawPrompt === '[prompt stripped]') {
    return mode === 'replay' ? '[prompt stripped]' : '';
  }
  const prompt = promptText(result.response?.prompt);
  if (prompt === '[prompt stripped]') {
    return prompt;
  }
  const final =
    promptText(result.response?.metadata?.redteamFinalPrompt || undefined) ||
    promptText(result.metadata?.redteamFinalPrompt || undefined);
  return mode === 'replay' ? final || prompt : prompt || final;
}

/** Build display-only variables without changing stored evaluation results. */
function projectDisplayVars(result: EvaluateResult, injectVar = 'prompt') {
  // Variable names can match Object.prototype properties.
  const displayVars = Object.assign(Object.create(null) as Vars, result.vars);
  let promptKey = injectVar;
  const actualPrompt = getExecutedPrompt(result);
  if (actualPrompt) {
    const keys = Object.keys(displayVars);
    const target = (keys.length === 1 ? keys : [injectVar, 'prompt', 'query', 'question']).find(
      (key) => key !== 'harmCategory' && (keys.length === 1 || displayVars[key]),
    );
    if (target) {
      promptKey = target;
      if (displayVars[target] !== '[prompt stripped]') {
        displayVars[target] = actualPrompt;
      }
    }
  }

  // Session metadata supplies display values for single and multi-turn runs.
  if (!displayVars.sessionId) {
    const metadataSessionIds = result.metadata?.sessionIds;
    if (Array.isArray(metadataSessionIds) && metadataSessionIds.length > 0) {
      displayVars.sessionId = metadataSessionIds.map(promptText).filter(Boolean).join('\n');
    } else if (result.metadata?.sessionId) {
      displayVars.sessionId = result.metadata.sessionId;
    }
  }

  // Runtime transforms can add variables absent from the test case.
  const transformDisplayVars = result.response?.metadata?.transformDisplayVars as
    | Record<string, string>
    | undefined;
  if (transformDisplayVars) {
    for (const [key, value] of Object.entries(transformDisplayVars)) {
      // Preserve existing values, including empty strings, zero, and false.
      if (!(key in displayVars)) {
        displayVars[key] = value;
      } else if (displayVars[key] !== value) {
        logger.debug(
          `[convertResultsToTable] transformDisplayVars key '${key}' collides with result.vars; preserving original value`,
        );
      }
    }
  }

  return { displayVars, promptKey };
}

export function getReportPrompt(result: EvaluateResult, injectVar?: string): string {
  const { displayVars: vars, promptKey } = projectDisplayVars(result, injectVar);
  return (
    promptText(vars[promptKey]) ||
    promptText(vars.query) ||
    promptText(vars.prompt) ||
    promptText(result.prompt?.raw)
  );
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
    // row.vars is reassigned later from `orderedVars`; initialize empty.
    const row = rowMap[result.testIdx] || {
      description: result.description || undefined,
      outputs: [],
      vars: [],
      test: result.testCase,
    };

    const { displayVars } = projectDisplayVars(result, eval_.config?.redteam?.injectVar);
    for (const varName of Object.keys(displayVars)) {
      varsForHeader.add(varName);
    }

    varValuesForRow.set(result.testIdx, displayVars);
    rowMap[result.testIdx] = row;

    row.outputs[result.promptIdx] = convertEvalResultToTableCell(result);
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

  return {
    head: {
      prompts: eval_.prompts,
      vars: orderedVars,
    },
    body: rows,
  };
}
