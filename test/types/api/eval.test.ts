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
      extra: 'preserved',
    });

    expect(parsed.extra).toBe('preserved');
    expect(parsed.version).toBe(4);

    expect(parsed.table.head).toBe(head);
    expect(parsed.table.body).toBe(body);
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

  it('rejects traces whose metadata cannot be serialized safely', () => {
    const metadata: Record<string, unknown> = {};
    metadata.self = metadata;

    const result = EvalSchemas.AddTraces.Request.safeParse([
      {
        traceId: 'trace-1',
        evaluationId: 'eval-1',
        testCaseId: 'test-1',
        metadata,
        spans: [],
      },
    ]);

    expect(result.success).toBe(false);
  });

  it('accepts traces for evaluation IDs accepted by the route', () => {
    const result = EvalSchemas.AddTraces.Request.safeParse([
      {
        traceId: 'trace-1',
        evaluationId: 'e'.repeat(129),
        testCaseId: 'test-1',
        spans: [],
      },
    ]);

    expect(result.success).toBe(true);
  });

  it('preserves stored span identifiers and names within the serialized record limit', () => {
    const name = 'stored operation '.repeat(260);
    const span = { name, spanId: 'a'.repeat(513), parentSpanId: 'b'.repeat(513), startTime: 1 };
    const traces = [
      {
        traceId: 'trace-1',
        evaluationId: 'eval-1',
        testCaseId: 'test-1',
        spans: [span],
      },
    ];
    expect(EvalSchemas.AddTraces.Request.parse(traces)[0].spans[0]).toMatchObject(span);
  });

  it('accepts persisted long test-case IDs', () => {
    const result = EvalSchemas.AddTraces.Request.safeParse([
      {
        traceId: 'trace-1',
        evaluationId: 'eval-1',
        testCaseId: 't'.repeat(513),
        spans: [],
      },
    ]);

    expect(result.success).toBe(true);
  });
});
