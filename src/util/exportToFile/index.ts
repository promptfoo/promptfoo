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

export function hasSessionMetadata(result: { metadata?: Record<string, unknown> }): boolean {
  const ids = result.metadata?.sessionIds;
  return Boolean(result.metadata?.sessionId || (Array.isArray(ids) && ids.length));
}

function formatTableVariables(row: EvaluateTableRow, names: string[]): string[] {
  return names.map((name) => {
    let value: unknown = row.test.vars?.[name];
    if (name === 'sessionId' && (value == null || value === '')) {
      // Multi-turn strategies can store one session ID per turn.
      const metadata = row.outputs.find((cell) => cell && hasSessionMetadata(cell))?.metadata;
      const ids = metadata?.sessionIds;
      if (Array.isArray(ids) && ids.length) {
        return ids.filter((id) => id != null && id !== '').join('\n');
      }
      value = metadata?.sessionId;
    }
    return typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
  });
}

export function buildTableRows(
  results: EvalResult[],
  vars: string[],
  promptCount: number,
): Map<number, EvaluateTableRow> {
  const rows = new Map<number, EvaluateTableRow>();
  for (const result of results) {
    let row = rows.get(result.testIdx);
    if (!row) {
      row = {
        description: result.description || undefined,
        outputs: new Array(promptCount),
        vars: [],
        test: result.testCase,
        testIdx: result.testIdx,
      };
      rows.set(result.testIdx, row);
    }
    row.outputs[result.promptIdx] = convertEvalResultToTableCell(result);
  }
  for (const row of rows.values()) {
    row.vars = formatTableVariables(row, vars);
  }
  return rows;
}
