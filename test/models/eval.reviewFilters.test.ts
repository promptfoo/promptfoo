import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { getDb } from '../../src/database/index';
import { evalResultsTable } from '../../src/database/tables';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { ResultFailureReason } from '../../src/types/index';

const searchQuery = "'; DROP TABLE eval_results; --";
const matchingOutput = `before ${searchQuery} after`;
const sourceFilter = [
  JSON.stringify({ type: 'metadata', field: 'source', operator: 'equals', value: 'review' }),
];
const comment = `!highlight Reviewer's "50%" sample_a with \\backslash`;
const human = { assertion: { type: 'human' }, pass: true, score: 1 };
const automatic = { assertion: { type: 'equals' }, pass: true, score: 1 };
const failedRating = { ...human, pass: false, score: 0 };
const both = { comment: '!highlight', componentResults: [human] };
const highlighted = { comment, componentResults: [] };
const rated = { componentResults: [automatic, failedRating, automatic] };

interface StoredResult {
  grade: Record<string, unknown> | null;
  output?: string;
  source?: string;
  success?: boolean;
}

async function store(rows: StoredResult[]) {
  const prompt = { raw: 'prompt', label: 'prompt', provider: 'echo' };
  const record = await Eval.create({}, [prompt], { completedPrompts: [prompt] });
  const db = await getDb();
  await db.insert(evalResultsTable).values(
    rows.map(({ grade, output = matchingOutput, source = 'review', success = true }, testIdx) => ({
      id: `${record.id}-${testIdx}`,
      evalId: record.id,
      testIdx,
      promptIdx: 0,
      testCase: {},
      prompt,
      provider: { id: 'echo' },
      success,
      score: success ? 1 : 0,
      failureReason: success ? ResultFailureReason.NONE : ResultFailureReason.ASSERT,
      response: { output },
      metadata: { source },
      // Legacy grades have whitespace and incomplete fields in their stored JSON.
      gradingResult: grade === null ? null : sql`${JSON.stringify(grade, null, 2)}`,
    })),
  );
  return (await Eval.findById(record.id))!;
}

let record: Eval;
beforeAll(async () => {
  await runDbMigrations();
  await store([{ grade: both }]); // Another evaluation has a matching row at index zero.
  record = await store([
    { grade: null },
    { grade: {} },
    { grade: { componentResults: null } },
    {
      grade: {
        comment: 'see !highlight',
        metadata: { comment: '!highlight', type: 'human' },
        componentResults: [
          { assertion: { type: 'humanoid' } },
          { assertion: { type: 'is-human' } },
        ],
      },
    },
    { grade: both },
    { grade: both, output: 'unrelated' },
    { grade: highlighted, success: false },
    { grade: rated, success: false },
    { grade: both, source: 'elsewhere' },
    { grade: both },
    { grade: both },
  ]);
});

describe.each([
  { name: 'all sources', filters: undefined, count: 5, tail: [8, 9, 10] },
  { name: 'the review source', filters: sourceFilter, count: 4, tail: [9, 10] },
])('review filters for $name', ({ filters, count, tail }) => {
  it.each([
    ['highlights', 6, highlighted],
    ['user-rated', 7, rated],
  ] as const)(
    'selects %s before counting and paging search results',
    async (filterMode, testIdx, grade) => {
      const selection = { filterMode, filters };
      const [all, page, empty] = await Promise.all([
        record.getTablePage(selection),
        record.getTablePage({ ...selection, searchQuery, offset: 1, limit: 2 }),
        record.getTablePage({ ...selection, searchQuery: 'absent' }),
      ]);
      const unsearched = [4, 5, testIdx, ...tail];
      expect(all.body.map((row) => row.testIdx)).toEqual(unsearched);
      expect(all.filteredCount).toBe(unsearched.length);
      expect(page).toMatchObject({
        totalCount: 11,
        filteredCount: count,
        body: [
          { testIdx, outputs: [{ pass: false, gradingResult: grade }] },
          { testIdx: tail[0], outputs: [{ pass: true, gradingResult: both }] },
        ],
      });
      expect(empty).toMatchObject({ totalCount: 11, filteredCount: 0, body: [] });

      const metrics = await record.getFilteredMetrics({ ...selection, searchQuery });
      expect(metrics[0].testPassCount + metrics[0].testFailCount).toBe(count);

      const indices = [];
      for (let offset = 0; offset < count; offset += 2) {
        const next = await record.getTablePage({ ...selection, searchQuery, offset, limit: 2 });
        expect(next.filteredCount).toBe(count);
        indices.push(...next.body.map((row) => row.testIdx));
      }
      expect(indices).toEqual([4, testIdx, ...tail]);
    },
  );
});
