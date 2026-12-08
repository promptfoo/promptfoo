import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runDbMigrations } from '../../../../src/migrate';
import Eval, * as evalModel from '../../../../src/models/eval';
import { clearEvalTables } from '../../../util/evalDb';
import { mcpSession } from '../session';

const tool = 'list_evaluations';
describe('MCP evaluation listing', () => {
  const session = mcpSession();
  beforeAll(async () => {
    await runDbMigrations();
  });
  beforeEach(async () => {
    await clearEvalTables();
    return clearEvalTables;
  });
  afterEach(() => vi.restoreAllMocks());
  const list = (args = {}) => session.call(tool, args);
  const create = (description: string, seconds = 0, marker = 'shared') =>
    Eval.create({ description, tests: [{ vars: { marker } }] }, [], {
      createdAt: new Date(seconds * 1_000),
    });

  it('reflects creation, edits and deletion in the same session', async () => {
    expect(await list()).toMatchObject({ summary: { totalCount: 0 }, evaluations: [] });
    const eval_ = await create('before');
    const listed = await list();
    expect(listed).toMatchObject({
      summary: { totalCount: 1 },
      evaluations: [{ evalId: eval_.id, datasetId: expect.any(String) }],
    });
    const { datasetId } = listed.evaluations[0];
    expect((await list({ datasetId })).evaluations[0].description).toBe('before');
    eval_.config.description = 'after';
    await eval_.save();
    expect(await list({ datasetId })).toMatchObject({
      evaluations: [{ description: 'after' }],
      summary: { cacheStats: { size: 0, calculatedSize: 0 } },
    });
    await eval_.delete();
    expect(await list({ datasetId })).toMatchObject({
      summary: { totalCount: 0 },
      evaluations: [],
      pagination: { totalPages: 0 },
    });
  });

  it('refreshes dataset pages after new saves and returns the oldest entry on the partial page', async () => {
    const first = await create('first');
    const datasetId = (await Eval.findById(first.id))?.datasetId;
    const page = (number: number) => list({ datasetId, pageSize: 2, page: number });
    expect((await page(1)).summary.totalCount).toBe(1);

    await create('second', 1);
    await create('third', 2);
    await create('other dataset', 3, 'excluded');
    expect(await page(1)).toMatchObject({
      summary: { totalCount: 3 },
      evaluations: [{ description: 'third' }, { description: 'second' }],
      pagination: {
        page: 1,
        pageSize: 2,
        totalItems: 3,
        totalPages: 2,
        hasNextPage: true,
        hasPreviousPage: false,
      },
    });
    expect(await page(2)).toMatchObject({
      evaluations: [{ description: 'first' }],
      pagination: { page: 2, totalItems: 3, hasNextPage: false, hasPreviousPage: true },
    });
    expect(await session.error(tool, { pageSize: 101 })).toContain('100');
  });

  it.each([
    {
      error: new Error('database is unavailable'),
      message: 'Failed to access evaluation database. Ensure promptfoo is properly initialized.',
    },
    {
      error: new Error('query interrupted'),
      message: 'Failed to list evaluations: query interrupted',
    },
  ])('reports $message and retries on the next request', async ({ error, message }) => {
    const eval_ = await create('available after retry');
    vi.spyOn(evalModel, 'getEvalSummaries').mockRejectedValueOnce(error);

    expect(await session.error(tool)).toContain(message);
    expect((await list()).evaluations).toMatchObject([{ evalId: eval_.id }]);
  });
});
