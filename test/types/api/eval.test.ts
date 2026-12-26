import { describe, expect, it } from 'vitest';
import { EvalSchemas } from '../../../src/types/api/eval';

describe('Eval API schemas', () => {
  const response = {
    table: { head: { prompts: [], vars: [] }, body: [] },
    totalCount: 1,
    filteredCount: 1,
    filteredMetrics: null,
    config: {},
    author: null,
    version: 4,
    id: 'eval-1',
    stats: {},
  };

  it('validates table response envelopes without deep-parsing table rows', () => {
    const body = new Proxy([{ outputs: [{ text: 'large output' }] }], {
      get(target, property, receiver) {
        if (property === '0') {
          throw new Error('table body was deep-parsed');
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const head = { prompts: [], vars: [] };

    const parsed = EvalSchemas.Table.Response.parse({
      ...response,
      table: { head, body },
      nonEmptyPromptIndices: [0],
      extra: 'preserved',
    });

    expect(parsed.extra).toBe('preserved');
    expect(parsed.version).toBe(4);

    expect(parsed.table.head).toBe(head);
    expect(parsed.table.body).toBe(body);
    expect(parsed.nonEmptyPromptIndices).toEqual([0]);
  });

  it('rejects a string version and a non-array body', () => {
    const schema = EvalSchemas.Table.Response;
    expect(schema.safeParse({ ...response, version: '4' }).success).toBe(false);
    const table = { ...response.table, body: 'not-an-array' };
    expect(schema.safeParse({ ...response, table }).success).toBe(false);
  });

  it('requires the row identifier and preserves the full persisted rating', () => {
    const schema = EvalSchemas.SubmitRating.Response;
    const rating = {
      success: true,
      score: 0.75,
      gradingResult: { pass: true, score: 0.75, reason: 'manual override' },
      promptIdx: 0,
    };
    const row = { id: 'result-123', ...rating };
    expect(schema.parse(row)).toEqual(row);
    expect(schema.safeParse(rating).success).toBe(false);
  });
});
