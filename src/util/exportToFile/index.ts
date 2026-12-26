import { tableCell, tableVariables } from '../../presentation/evalTableCells';

import type EvalResult from '../../models/evalResult';
import type { EvaluateTableRow } from '../../types/index';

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
    row.outputs[result.promptIdx] = tableCell(result);
  }
  for (const row of rows.values()) {
    row.vars = tableVariables(row, vars);
  }
  return rows;
}
