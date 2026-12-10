import { beforeAll, expect, it } from 'vitest';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { getCachedResultsCount, getTotalResultRowCount } from '../../src/models/evalPerformance';
import EvalResult from '../../src/models/evalResult';
import { createEvaluateResult } from '../factories/eval';

const row = (testIdx: number, promptIdx: number) => createEvaluateResult({ testIdx, promptIdx });
async function counts(id: string) {
  return { cases: await getCachedResultsCount(id), rows: await getTotalResultRowCount(id) };
}

beforeAll(async () => {
  await runDbMigrations();
});

it('refreshes distinct-case and row counts after single and bulk result writes (#9348)', async () => {
  const record = await Eval.create({}, []);
  const other = await Eval.create({}, []);
  await other.addResult(row(2, 0));
  expect(await counts(record.id)).toEqual({ cases: 0, rows: 0 });
  await EvalResult.createFromEvaluateResult(record.id, row(2, 0));
  expect(await counts(record.id)).toEqual({ cases: 1, rows: 1 });
  await EvalResult.createManyFromEvaluateResult([row(2, 1), row(7, 0), row(7, 1)], record.id);
  expect(await counts(record.id)).toEqual({ cases: 2, rows: 4 });
  expect(await counts(other.id)).toEqual({ cases: 1, rows: 1 });
  await record.addResult(row(9, 0));
  expect(await counts(record.id)).toEqual({ cases: 3, rows: 5 });
  await record.delete();
  expect(await counts(record.id)).toEqual({ cases: 0, rows: 0 });
  expect(await counts(other.id)).toEqual({ cases: 1, rows: 1 });
});
