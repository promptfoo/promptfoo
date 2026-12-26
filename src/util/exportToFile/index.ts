import { getTableCellMedia, getTableCellText } from '../../presentation/evalTableCells';

import type EvalResult from '../../models/evalResult';
import type { EvaluateTableOutput, EvaluateTableRow } from '../../types/index';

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

export function formatTableVariables(
  result: { testCase?: { vars?: Record<string, unknown> }; metadata?: Record<string, unknown> },
  names: string[],
): string[] {
  return names.map((name) => {
    let value = result.testCase?.vars?.[name];
    if (name === 'sessionId' && (value == null || value === '')) {
      // Multi-turn strategies can store one session ID per turn.
      const ids = result.metadata?.sessionIds;
      if (Array.isArray(ids) && ids.length) {
        return ids.filter((id) => id != null && id !== '').join('\n');
      }
      value = result.metadata?.sessionId;
    }
    return typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
  });
}

export function convertTestResultsToTableRow(
  results: EvalResult[],
  varsForHeader: string[],
): EvaluateTableRow {
  const row = {
    description: results[0].description || undefined,
    outputs: [] as EvaluateTableRow['outputs'],
    vars: formatTableVariables(results[0], varsForHeader),
    test: results[0].testCase,
    testIdx: results[0].testIdx,
  };

  for (const result of results) {
    row.outputs[result.promptIdx] = convertEvalResultToTableCell(result);
  }

  return row;
}
