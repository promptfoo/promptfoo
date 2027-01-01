import { getTableCellMedia, getTableCellText } from '../../presentation/evalTableCells';

import type EvalResult from '../../models/evalResult';
import type { EvaluateTableOutput, EvaluateTableRow } from '../../types/index';

export function convertEvalResultToCsvCell(result: EvalResult) {
  return {
    text: getTableCellText(result),
    pass: result.success,
    score: result.score,
    namedScores: result.namedScores,
    failureReason: result.failureReason,
    gradingResult: result.gradingResult,
    metadata: result.metadata,
  };
}

export function convertEvalResultToTableCell(result: EvalResult): EvaluateTableOutput {
  const resultText = getTableCellText(result);
  return {
    ...result,
    id: result.id || `${result.testIdx}-${result.promptIdx}`,
    text: resultText || '',
    prompt: result.prompt.raw,
    provider: result.provider?.label || result.provider?.id || 'unknown provider',
    pass: result.success,
    cost: result.cost || 0,
    ...getTableCellMedia(result),
  };
}

export function convertTestResultsToTableRow(
  results: EvalResult[],
  varsForHeader: string[],
): EvaluateTableRow {
  const row = {
    description: results[0].description || undefined,
    outputs: [] as EvaluateTableRow['outputs'],
    vars: Object.values(varsForHeader).map((varName) => {
      // For sessionId, check metadata first if not in testCase.vars
      // Multi-turn strategies (IterativeMeta, Crescendo, etc.) store multiple sessionIds in metadata.sessionIds array
      // Single-turn strategies store a single sessionId in metadata.sessionId
      if (varName === 'sessionId') {
        const sessionIdFromVars = results[0].testCase.vars?.sessionId;
        if (sessionIdFromVars != null && sessionIdFromVars !== '') {
          return typeof sessionIdFromVars === 'string'
            ? sessionIdFromVars
            : JSON.stringify(sessionIdFromVars);
        }
        // Check metadata.sessionIds array first (multi-turn strategies)
        const metadataSessionIds = results[0].metadata?.sessionIds;
        if (Array.isArray(metadataSessionIds) && metadataSessionIds.length > 0) {
          return metadataSessionIds
            .filter((id) => id != null && id !== '')
            .map(String)
            .join('\n');
        }
        // Fall back to metadata.sessionId (single-turn strategies)
        const metadataSessionId = results[0].metadata?.sessionId;
        if (metadataSessionId != null) {
          return typeof metadataSessionId === 'string'
            ? metadataSessionId
            : JSON.stringify(metadataSessionId);
        }
        return '';
      }
      const varValue = results[0].testCase.vars?.[varName] ?? '';
      if (typeof varValue === 'string') {
        return varValue;
      }
      return JSON.stringify(varValue);
    }),
    test: results[0].testCase,
    testIdx: results[0].testIdx,
  };

  for (const result of results) {
    row.outputs[result.promptIdx] = convertEvalResultToTableCell(result);
  }

  return row;
}
