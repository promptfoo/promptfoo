import { eq } from 'drizzle-orm';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { getDb } from '../../src/database/index';
import { evalsTable } from '../../src/database/tables';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { deleteAllEvals } from '../../src/util/database';

beforeAll(() => runDbMigrations());
afterEach(() => deleteAllEvals());

it.each([
  [undefined, 'Renamed (Copy)'],
  ['Custom', 'Custom'],
])(
  'names a copy of the current source when the requested description is %s',
  async (requested, name) => {
    const source = await Eval.create({ description: 'Original' }, [], { id: 'source' });
    source.config.description = 'Renamed';
    const copy = await source.copy(requested);
    expect(copy.config.description).toBe(name);
    expect(copy.description).toBe(name);
    expect((await Eval.findById(source.id))?.description).toBe('Original');
  },
);

it('recovers a column-only description on legacy rows and persists later edits', async () => {
  const { id } = await Eval.create({ description: 'Archived' }, [], { id: 'legacy' });
  const db = await getDb();
  await db.update(evalsTable).set({ config: {} }).where(eq(evalsTable.id, id)).run();
  const [entry] = await Eval.getMany();
  expect(entry.description).toBe('Archived');
  const source = (await Eval.findById(id))!;
  expect((await source.copy()).config.description).toBe('Archived (Copy)');

  source.description = 'Updated';
  await source.save();
  expect((await Eval.findById(id))?.config.description).toBe('Updated');
  source.description = undefined;
  await source.save();
  expect((await Eval.findById(id))?.description).toBeUndefined();
});
