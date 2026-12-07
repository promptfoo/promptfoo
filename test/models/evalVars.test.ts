import { afterEach, beforeAll, expect, it } from 'vitest';
import { runDbMigrations } from '../../src/migrate';
import Eval, { EvalQueries } from '../../src/models/eval';
import { deleteAllEvals } from '../../src/util/database';
import { createEvaluateResult } from '../factories/eval';

beforeAll(async () => {
  await runDbMigrations();
});

afterEach(async () => {
  await deleteAllEvals();
});

async function createEval(id: string, vars: Record<string, string>) {
  const record = await Eval.create({}, [], { id });
  await record.addResult(createEvaluateResult({ testCase: { vars } }));
  return record;
}

it('lists variables for imported evaluation IDs that match Object.prototype keys', async () => {
  const populated = await createEval('constructor', { name: 'Ada' });
  const empty = await createEval('__proto__', {});
  const vars = await EvalQueries.getVarsFromEvals([populated, empty]);
  expect(vars[populated.id]).toEqual(['name']);
  expect(vars[empty.id]).toBeUndefined();
});

it('finds keys for a selection larger than SQLite’s parameter limit', async () => {
  const first = await createEval('first', { name: 'Ada' });
  const last = await createEval('last', { city: 'York' });
  await createEval('other', { age: '10' });
  const missing = Array.from({ length: 32_766 }, (_, i) => ({ id: String(i) }));
  const selection = [first, ...missing, last];
  expect(await EvalQueries.getVarsFromEvals(selection)).toEqual({
    first: ['name'],
    last: ['city'],
  });
});

it('lists and backfills usable variable names across mixed imported test cases', async () => {
  const record = await createEval('imported-\ud800', { zulu: 'z' });
  const legacyVars = [JSON.stringify({ alpha: 'a', zulu: 'z' }), 'file://vars.yaml', ['vars.yaml']];
  for (const [index, vars] of legacyVars.entries()) {
    // @ts-expect-error Imports can store unresolved file refs or serialized vars.
    await record.addResult(createEvaluateResult({ testIdx: index + 1, testCase: { vars } }));
  }

  expect((await Eval.findById(record.id))?.vars).toEqual(['alpha', 'zulu']);
  expect(await EvalQueries.getVarsFromEvals([record])).toEqual({
    'imported-\ufffd': ['alpha', 'zulu'],
  });
});
