import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getDb, getDbSignalPath } from '../../src/database';
import { readSignalEvalId } from '../../src/database/signal';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import * as evalMutation from '../../src/models/evalMutation';
import EvalResult from '../../src/models/evalResult';
import { createApp } from '../../src/server/server';
import { getTraceStore } from '../../src/tracing/store';
import { setConfigDirectoryPath } from '../../src/util/config/manage';
import { clearStandaloneEvalCache } from '../../src/util/database';
import { STRIPPED_TABLE_CELL_PROMPT } from '../../src/util/eval/evalTableUtils';
import { oldStyleEval } from '../factories/data/eval/database_records';
import {
  createCompletedPrompt,
  createEvaluateResult,
  createEvaluateSummaryV2,
} from '../factories/eval';
import EvalFactory from '../factories/evalFactory';
import { clearEvalTables } from '../util/evalDb';
import { setupTestServer } from '../util/testServer';
import { createTempDir, removeTempDir } from '../util/utils';

function isolateSignalFile() {
  const dir = createTempDir();
  setConfigDirectoryPath(dir);
  onTestFinished(() => {
    setConfigDirectoryPath(undefined);
    removeTempDir(dir);
  });
}

const api = setupTestServer(createApp, runDbMigrations);
const endpoint = (record: Eval) => '/api/eval/' + record.id;

async function rejectWrites(table: 'evals' | 'eval_results', condition = '1') {
  const db = await getDb();
  for (const event of ['INSERT', 'UPDATE']) {
    await db.run(
      `CREATE TRIGGER reject_${event} BEFORE ${event} ON ${table} WHEN ${condition} BEGIN SELECT RAISE(ABORT, 'write failed'); END`,
    );
    onTestFinished(async () => {
      await db.run(`DROP TRIGGER reject_${event}`);
    });
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  const db = await getDb();
  await db.run('DELETE FROM spans');
  await db.run('DELETE FROM traces');
  await clearEvalTables(clearStandaloneEvalCache);
});

it('accepts a v3 share and preserves its stored responses and table', async () => {
  const { results, config } = oldStyleEval();
  const response = await api.post('/api/eval').send({ data: { results, config } }).expect(200);
  const stored = await Eval.findById(response.body.id);
  const summary = await stored!.toEvaluateSummary();
  expect(summary.results.map((row) => row.response?.output)).toEqual([
    'Bonjour le monde.',
    'Salut tout le monde !',
  ]);
  expect(await stored!.getResults()).toEqual(results.results);
  expect(summary.version).toBe(2);
  expect(summary.stats).toEqual(results.stats);
  expect((await stored!.getTable()).body[0].outputs[1].text).toBe('Salut tout le monde !');
});

it('retains cached history and the signal through failed v3 and v4 shares and refreshes both on retry', async () => {
  isolateSignalFile();
  const db = await getDb();
  function share(label: string) {
    const results = createEvaluateSummaryV2();
    results.table.head.prompts = [createCompletedPrompt(`body ${label}`, { label })];
    const config = { tags: { suite: label }, tests: [{ description: label }] };
    return api.post('/api/eval').send({ data: { results, config } });
  }
  async function history() {
    const { body } = await api.get('/api/history').expect(200);
    return body.data as Array<{ evalId: string; promptId: string; uuid: string }>;
  }
  const tables = [
    'evals',
    'prompts',
    'tags',
    'datasets',
    'evals_to_prompts',
    'evals_to_tags',
    'evals_to_datasets',
  ];
  const snapshot = () => Promise.all(tables.map((name) => db.all('SELECT * FROM ' + name)));
  const signal = () => readFileSync(getDbSignalPath(), 'utf8');

  const { body: first } = await share('abc').expect(200);
  const cached = await history();
  const published = signal();
  const stored = await snapshot();
  expect(cached).toMatchObject([
    {
      evalId: first.id,
      uuid: expect.any(String),
      promptId: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    },
  ]);

  await db.run(
    "CREATE TRIGGER fail_tags BEFORE INSERT ON evals_to_tags BEGIN SELECT RAISE(ABORT, 'failed'); END",
  );
  try {
    await share('xyz').expect(500);
    expect(await snapshot()).toEqual(stored);
    await api
      .post('/api/eval')
      .send({
        config: { tags: { suite: 'v4' }, tests: [{ description: 'v4' }] },
        prompts: [createCompletedPrompt('another prompt')],
        results: [],
      })
      .expect(500);
    expect(await snapshot()).toEqual(stored);
    expect(signal()).toBe(published);
    // Rebuilding history assigns a fresh UUID to each displayed row.
    expect(await history()).toEqual(cached);
  } finally {
    await db.run('DROP TRIGGER fail_tags');
  }

  const { body: second } = await share('xyz').expect(200);
  expect(readSignalEvalId()).toBe(second.id);
  expect((await history()).map((row) => row.evalId).sort()).toEqual([first.id, second.id].sort());
});

it('keeps v4 trace links and answers across the initial save and two appended chunks', async () => {
  const initial = {
    testIdx: 0,
    traceId: 'trace-0',
    evaluationId: 'execution-0',
    response: { output: 'first answer' },
    metadata: { source: 'initial' },
  };
  const appended = {
    testIdx: 1,
    traceId: 'trace-1',
    provider: { id: 'echo', label: 'appended provider' },
    evaluationId: 'execution-1',
    response: { output: 'second answer' },
    metadata: { source: 'append' },
  };
  const final = { testIdx: 2, response: { output: 'last answer' } };
  const response = await api
    .post('/api/eval')
    .send({
      createdAt: 0,
      config: {},
      prompts: [{ raw: 'template', label: 'chat' }],
      results: [createEvaluateResult(initial)],
    })
    .expect(200);
  const { id } = response.body;
  for (const row of [appended, final]) {
    await api
      .post('/api/eval/' + id + '/results')
      .send([{ ...createEvaluateResult(row), id: 'chunk-' + row.testIdx }])
      .expect(204);
  }
  const stored = await Eval.findById(id);
  const summary = await stored!.toEvaluateSummary();
  expect(stored!.prompts).toMatchObject([{ raw: 'template', label: 'chat' }]);
  expect(JSON.stringify(summary)).not.toContain('__promptfoo');
  expect(summary.timestamp).toBe('1970-01-01T00:00:00.000Z');
  expect(summary.results.sort((a, b) => a.testIdx - b.testIdx)).toMatchObject([
    initial,
    appended,
    final,
  ]);
});

it('returns a JSON error and redacts provider credentials when the initial prompt write fails', async () => {
  const secret = 'sk-test-12345678901234567890';
  const error = vi.spyOn(logger, 'error');
  const config = (apiKey: string) => ({ providers: [{ id: 'openai:gpt-4o', config: { apiKey } }] });
  await rejectWrites('evals', 'json_array_length(NEW.prompts) > 0');
  const response = await api
    .post('/api/eval')
    .send({
      config: config(secret),
      prompts: [{ raw: 'hello', label: 'hello' }],
      results: [],
    })
    .expect(500);
  expect(response.body).toEqual({ error: 'Failed to write eval to database' });
  expect(error.mock.calls).toContainEqual([
    'Failed to write eval to database',
    expect.objectContaining({ body: expect.objectContaining({ config: config('[REDACTED]') }) }),
  ]);
  expect(JSON.stringify(error.mock.calls)).not.toContain(secret);
});

describe('manual ratings', () => {
  const rating = (record: Eval, row: EvalResult) =>
    endpoint(record) + '/results/' + row.id + '/rating';

  it('rejects a rating for a row owned by another eval before updating either record', async () => {
    const first = await EvalFactory.create();
    const second = await EvalFactory.create();
    const [row] = await EvalResult.findManyByEvalId(second.id);
    const response = await api.post(rating(first, row)).send({ pass: false, score: 0 }).expect(404);
    expect(response.body.error).toBe('Result not found');
    expect(await EvalResult.findById(row.id)).toMatchObject({
      gradingResult: row.gradingResult,
      success: true,
      score: 1,
    });
    for (const record of [first, second]) {
      expect((await Eval.findById(record.id))?.prompts).toEqual(record.prompts);
    }
  });

  it('reports a storage error when the ownership lookup fails', async () => {
    const record = await EvalFactory.create();
    const [row] = await EvalResult.findManyByEvalId(record.id);
    const db = await getDb();
    await db.run('ALTER TABLE eval_results RENAME TO unavailable_results');
    try {
      const response = await api
        .post(rating(record, row))
        .send({ pass: true, score: 1 })
        .expect(500);
      expect(response.body).toEqual({ error: 'Failed to submit rating' });
    } finally {
      await db.run('ALTER TABLE unavailable_results RENAME TO eval_results');
    }
  });

  it('preserves metrics and withholds the refresh notification when the row write fails', async () => {
    const record = await EvalFactory.create();
    const [row] = await EvalResult.findManyByEvalId(record.id);
    await rejectWrites('eval_results');
    isolateSignalFile();
    const response = await api
      .post(rating(record, row))
      .send({ pass: false, score: 0 })
      .expect(500);
    expect(response.body).toEqual({ error: 'Failed to submit rating' });
    expect(existsSync(getDbSignalPath())).toBe(false);
    expect((await Eval.findById(record.id))?.prompts).toEqual(record.prompts);
  });

  it.each([
    { initial: true, pass: true, score: 1, tests: 1, assertions: 2, total: 1 },
    { initial: true, pass: false, score: 0.25, tests: 0, assertions: 1, total: 0.25 },
    { initial: false, pass: true, score: 0.75, tests: 2, assertions: 2, total: 1.75 },
    { initial: false, pass: false, score: 0, tests: 1, assertions: 1, total: 1 },
  ])(
    'returns and persists a rating from $initial to $pass at score $score',
    async ({ initial, pass, score, tests, assertions, total }) => {
      const record = await EvalFactory.create();
      const row = (await EvalResult.findManyByEvalId(record.id)).find(
        (result) => result.success === initial,
      )!;
      const human = { pass, score, reason: 'Reviewed', assertion: { type: 'human' } };
      const gradingResult = {
        ...row.gradingResult,
        pass,
        score,
        reason: 'Reviewed',
        componentResults: [...row.gradingResult!.componentResults!, human],
      };
      const expected = { id: row.id, gradingResult, score, success: pass };
      isolateSignalFile();
      const response = await api.post(rating(record, row)).send(gradingResult).expect(200);
      expect(response.body).toMatchObject(expected);
      expect(await EvalResult.findById(row.id)).toMatchObject(expected);
      expect((await Eval.findById(record.id))?.prompts[row.promptIdx].metrics).toMatchObject({
        testPassCount: tests,
        testFailCount: 2 - tests,
        assertPassCount: assertions,
        assertFailCount: 3 - assertions,
        score: total,
      });
      expect(readSignalEvalId()).toBe(record.id);
    },
  );

  it('counts one human assertion when a reviewer resubmits and changes the verdict', async () => {
    const record = await EvalFactory.create();
    const [row] = await EvalResult.findManyByEvalId(record.id);
    for (const pass of [false, false, true, false]) {
      const verdict = { pass, score: Number(pass), reason: 'Revised' };
      const gradingResult = {
        ...verdict,
        componentResults: [
          ...row.gradingResult!.componentResults!,
          { ...verdict, assertion: { type: 'human' } },
        ],
      };
      await api.post(rating(record, row)).send(gradingResult).expect(200);
      expect(await EvalResult.findById(row.id)).toMatchObject({
        gradingResult,
        score: verdict.score,
      });
      expect((await Eval.findById(record.id))?.prompts[row.promptIdx].metrics).toMatchObject(
        pass
          ? { assertPassCount: 2, assertFailCount: 1, testPassCount: 1, testFailCount: 1, score: 1 }
          : {
              assertPassCount: 1,
              assertFailCount: 2,
              testPassCount: 0,
              testFailCount: 2,
              score: 0,
            },
      );
    }
  });
});

describe('saving table edits', () => {
  const source =
    'az://{{ account }}/container/{{ suite }}.yaml?sp=r&sig=azure-secret&sv={{ version }}';
  it.each(['inline tests', 'an Azure SAS URL'])('preserves %s on a rename', async (form) => {
    const record = await EvalFactory.create();
    if (form === 'an Azure SAS URL') {
      record.config.tests = source;
      await record.save();
    }
    const url = endpoint(record);
    const originalTable = await record.getTable();
    const { body } = await api.get(url + '/table').expect(200);
    if (form === 'an Azure SAS URL') {
      expect(body.config.tests).toBe(source.replace('azure-secret', '%5BREDACTED%5D'));
    } else {
      expect(body.config.tests).toEqual(record.config.tests);
    }
    const edit = { description: 'renamed', otherField: 'value' };
    const response = await api
      .patch(url)
      .send({ config: { ...body.config, ...edit } })
      .expect(200);
    expect(response.body).toEqual({ message: 'Eval updated successfully' });
    const saved = await Eval.findById(record.id);
    expect(saved?.config).toMatchObject({
      ...edit,
      tests: record.config.tests,
    });
    expect(await saved?.getTable()).toEqual(originalTable);
  });
});

describe('oversized tables', () => {
  const small = 'small',
    medium = 'medium prompt. '.repeat(20),
    large = 'longer prompt. '.repeat(40);
  const short = 'short '.repeat(10);
  const stripped = STRIPPED_TABLE_CELL_PROMPT;
  async function limitTableBy(deficit: number) {
    const record = await EvalFactory.createEmpty();
    const first = record.prompts[0];
    await record.addPrompts([first, { ...first, label: 'second' }]);
    for (const [testIdx, row] of [
      [small, large],
      [medium, short],
    ].entries()) {
      for (const [promptIdx, raw] of row.entries()) {
        await record.addResult(
          createEvaluateResult({ testIdx, promptIdx, prompt: { raw, label: 'template' } }),
        );
      }
    }
    const path = endpoint(record) + '/table';
    const baseline = await api.get(path).expect(200);
    const limit = Buffer.byteLength(baseline.text) - deficit;
    const stringify = JSON.stringify;
    vi.spyOn(JSON, 'stringify').mockImplementation((...args: Parameters<typeof JSON.stringify>) => {
      const json = stringify(...args);
      if (args[0]?.table && Buffer.byteLength(json) > limit) {
        throw new RangeError('Invalid string length');
      }
      return json;
    });
    return path;
  }

  it.each([
    { deficit: 500, expected: [small, stripped, medium, short] },
    { deficit: 800, expected: [small, stripped, stripped, short] },
    { deficit: 940, expected: [small, stripped, stripped, stripped] },
  ])(
    'drops only the largest prompts required to save $deficit bytes',
    async ({ deficit, expected }) => {
      const path = await limitTableBy(deficit);
      const { body } = await api.get(path).expect(200);
      expect(body.config.tests).toHaveLength(2);
      expect(
        body.table.body.flatMap((row: { outputs: { prompt: string }[] }) =>
          row.outputs.map((cell) => cell.prompt),
        ),
      ).toEqual(expected);
    },
  );

  it('returns actionable 413 when stripping all prompts is insufficient', async () => {
    const path = await limitTableBy(1000);
    const { body } = await api.get(path).expect(413);
    expect(body.error).toMatch(/try reducing the page size/i);
  });
});

it('limits metadata keys and values to the selected evaluations and excludes internal linkage', async () => {
  const target = await EvalFactory.create();
  const comparison = await EvalFactory.create();
  const unrelated = await EvalFactory.create();
  const url = endpoint(target) + '/metadata-keys';
  expect((await api.get(url).expect(200)).body.keys).toEqual([]);
  const [one, two] = await EvalResult.findManyByEvalId(target.id);
  one.metadata = { shared: 1, first: 1 };
  one.traceId = 'trace-id';
  two.metadata = { shared: 2, second: 1 };
  const [other] = await EvalResult.findManyByEvalId(comparison.id);
  other.metadata = { comparison: 1 };
  const [outside] = await EvalResult.findManyByEvalId(unrelated.id);
  outside.metadata = { shared: 3, unrelated: 1 };
  for (const row of [one, two, other, outside]) {
    await row.save();
  }
  expect((await api.get(url).expect(200)).body.keys).toEqual(['first', 'second', 'shared']);
  const response = await api.get(url).query({ comparisonEvalIds: comparison.id }).expect(200);
  expect(response.body.keys).toEqual(['comparison', 'first', 'second', 'shared']);
  const values = endpoint(target) + '/metadata-values';
  await api
    .get(values)
    .query({ key: 'shared' })
    .expect(200, { values: ['1', '2'] });
  await api.get(values).query({ key: '__promptfoo' }).expect(200, { values: [] });
  one.metadata = { '__promptfoo.traceLinkage': 'internal' };
  await one.save();
  await api.get(values).query({ key: '__promptfoo.traceLinkage' }).expect(200, { values: [] });
  const missing = await api.get(url).query({ comparisonEvalIds: 'absent' }).expect(400);
  expect(missing.body.error).toContain('absent');
});

it('distinguishes a missing primary eval from an empty metadata list', async () => {
  const response = await api.get('/api/eval/missing/metadata-keys').expect(404);
  expect(response.body.error).toBe('Eval not found');
});

describe('POST /:id/traces', () => {
  function trace(traceId: string) {
    return {
      traceId,
      evaluationId: 'source-eval',
      testCaseId: 'test-case-1',
      metadata: { source: 'self-hosted-share' },
      spans: [
        {
          spanId: 'span-1',
          name: 'provider call',
          startTime: 1000,
          endTime: 2000,
          attributes: { model: 'test-model' },
          status: { code: 'error' as const, message: 'provider failed' },
        },
      ],
    };
  }

  it.each(['trace', 'span'])(
    'rejects oversized unknown %s fields before writing',
    async (record) => {
      const eval_ = await EvalFactory.create();
      const traceId = randomUUID();
      const payload = trace(traceId);
      Object.assign(record === 'trace' ? payload : payload.spans[0], {
        extension: 'x'.repeat(1_000_001),
      });
      const response = await api.post(`/api/eval/${eval_.id}/traces`).send([payload]);
      expect(response.status).toBe(400);
      expect(await getTraceStore().getTrace(traceId)).toBeNull();
    },
  );

  it('bounds the complete trace request across individually valid records', async () => {
    const eval_ = await EvalFactory.create();
    const traces = Array.from({ length: 10 }, () => ({
      ...trace(randomUUID()),
      extension: 'x'.repeat(900_000),
    }));
    const response = await api.post(`/api/eval/${eval_.id}/traces`).send(traces);
    expect(response.status).toBe(400);
    expect(await getTraceStore().getTracesByEvaluation(eval_.id)).toEqual([]);
  });

  it('persists a trace and makes retries idempotent', async () => {
    const eval_ = await EvalFactory.create();
    const traceId = randomUUID();
    const payload = [trace(traceId)];
    const spanName = 'n'.repeat(4_097);
    payload[0].spans[0].name = spanName;
    Object.assign(payload[0].spans[0].attributes, { 'url.query': 'token=secret' });
    const statusMessage = 'x'.repeat(4_097);
    payload[0].spans[0].status.message = statusMessage;

    const firstResponse = await api.post(`/api/eval/${eval_.id}/traces`).send(payload);
    const retryResponse = await api.post(`/api/eval/${eval_.id}/traces`).send(payload);

    expect(firstResponse.status).toBe(204);
    expect(retryResponse.status).toBe(204);
    const storedTrace = await getTraceStore().getTrace(traceId, {
      sanitizeAttributes: false,
    });
    expect(storedTrace).toMatchObject({
      traceId,
      evaluationId: eval_.id,
      testCaseId: 'test-case-1',
      metadata: { source: 'self-hosted-share' },
    });
    expect(storedTrace?.spans).toHaveLength(1);
    expect(storedTrace?.spans[0]).toMatchObject({
      spanId: 'span-1',
      name: spanName,
      attributes: { model: 'test-model', 'url.query': 'token=%5BREDACTED%5D' },
      statusCode: 2,
      statusMessage,
    });
  });

  it('accepts legacy empty trace strings that existing storage permits', async () => {
    const eval_ = await EvalFactory.create();
    const legacyTrace = trace(randomUUID());
    legacyTrace.testCaseId = '';
    legacyTrace.spans[0].spanId = '';
    legacyTrace.spans[0].name = '';

    const response = await api.post(`/api/eval/${eval_.id}/traces`).send([legacyTrace]);

    expect(response.status).toBe(204);
    await expect(getTraceStore().getTrace(legacyTrace.traceId)).resolves.toMatchObject({
      testCaseId: '',
      spans: [{ spanId: '', name: '' }],
    });
  });

  it('rejects oversized trace batches before persisting any rows', async () => {
    const eval_ = await EvalFactory.create();
    const traces = Array.from({ length: 1_001 }, (_, index) => trace(`bounded-trace-${index}`));

    const response = await api.post(`/api/eval/${eval_.id}/traces`).send(traces);

    expect(response.status).toBe(400);
    await expect(getTraceStore().getTracesByEvaluation(eval_.id)).resolves.toEqual([]);
  });

  it('rejects an oversized span batch before persisting its trace', async () => {
    const eval_ = await EvalFactory.create();
    const oversizedTrace = trace(randomUUID());
    oversizedTrace.spans = Array.from({ length: 10_001 }, (_, index) => ({
      ...oversizedTrace.spans[0],
      spanId: `span-${index}`,
    }));

    const response = await api.post(`/api/eval/${eval_.id}/traces`).send([oversizedTrace]);

    expect(response.status).toBe(400);
    await expect(getTraceStore().getTrace(oversizedTrace.traceId)).resolves.toBeNull();
  });

  it('persists large valid span sets in SQLite-safe batches', async () => {
    const eval_ = await EvalFactory.create();
    const largeTrace = trace(randomUUID());
    largeTrace.spans = Array.from({ length: 7_000 }, (_, index) => ({
      ...largeTrace.spans[0],
      spanId: `span-${index}`,
    }));

    const response = await api.post(`/api/eval/${eval_.id}/traces`).send([largeTrace]);

    expect(response.status).toBe(204);
    const stored = await getTraceStore().getTrace(largeTrace.traceId, {
      sanitizeAttributes: false,
    });
    expect(stored?.spans).toHaveLength(7_000);
  });

  it('returns a generic JSON error when eval lookup fails', async () => {
    const internalDetail = 'sqlite path=/home/alice/.promptfoo token=TOP_SECRET';
    vi.spyOn(Eval, 'findById').mockRejectedValueOnce(new Error(internalDetail));

    const response = await api.post('/api/eval/lookup-failure/traces').send([trace(randomUUID())]);

    expect(response.status).toBe(500);
    expect(response.type).toBe('application/json');
    expect(response.body).toEqual({ error: 'Failed to add traces to eval' });
    expect(response.text).not.toContain(internalDetail);
  });

  it('recovers missing spans when a prior attempt created only the trace', async () => {
    const eval_ = await EvalFactory.create();
    const traceId = randomUUID();
    const traceStore = getTraceStore();
    await traceStore.createTrace({
      traceId,
      evaluationId: eval_.id,
      testCaseId: 'test-case-1',
      metadata: { source: 'self-hosted-share' },
    });

    const response = await api.post(`/api/eval/${eval_.id}/traces`).send([trace(traceId)]);

    expect(response.status).toBe(204);
    const storedTrace = await traceStore.getTrace(traceId, { sanitizeAttributes: false });
    expect(storedTrace?.spans).toHaveLength(1);
    expect(storedTrace?.spans[0]).toMatchObject({
      spanId: 'span-1',
      statusCode: 2,
      statusMessage: 'provider failed',
    });
  });

  it('rejects a trace ID already owned by another eval', async () => {
    const firstEval = await EvalFactory.create();
    const secondEval = await EvalFactory.create();
    const traceId = randomUUID();

    const firstResponse = await api.post(`/api/eval/${firstEval.id}/traces`).send([trace(traceId)]);
    const conflictingResponse = await api
      .post(`/api/eval/${secondEval.id}/traces`)
      .send([trace(traceId)]);

    expect(firstResponse.status).toBe(204);
    expect(conflictingResponse.status).toBe(409);
    expect(conflictingResponse.body).toEqual({ error: 'Trace ID already exists' });
    expect(await getTraceStore().getTracesByEvaluation(secondEval.id)).toEqual([]);
  });

  it('rolls back the trace row when span insertion fails', async () => {
    const eval_ = await EvalFactory.create();
    const traceId = randomUUID();
    const invalidTrace = trace(traceId);
    invalidTrace.spans[0].name = null as unknown as string;

    await expect(eval_.appendTraces([invalidTrace])).rejects.toThrow();
    expect(await getTraceStore().getTrace(traceId)).toBeNull();

    await expect(eval_.appendTraces([trace(traceId)])).resolves.toBe(true);
    expect(await getTraceStore().getTrace(traceId)).toMatchObject({
      traceId,
      evaluationId: eval_.id,
      spans: [{ spanId: 'span-1', name: 'provider call' }],
    });
  });

  it('rejects a multi-trace batch atomically when one trace belongs to another eval', async () => {
    const firstEval = await EvalFactory.create();
    const secondEval = await EvalFactory.create();
    const collidingId = randomUUID();
    const freshId = randomUUID();

    // The colliding trace is owned by firstEval.
    await expect(firstEval.appendTraces([trace(collidingId)])).resolves.toBe(true);
    await expect(
      firstEval.appendTraces([{ ...trace(collidingId), testCaseId: 'wrong' }]),
    ).resolves.toBe(false);

    // A batch mixing a brand-new trace with the colliding one must be rejected as a whole,
    // and must NOT partially persist the new trace into secondEval.
    await expect(secondEval.appendTraces([trace(freshId), trace(collidingId)])).resolves.toBe(
      false,
    );
    expect(await getTraceStore().getTrace(freshId)).toBeNull();
    expect(await getTraceStore().getTracesByEvaluation(secondEval.id)).toEqual([]);
  });

  it('rolls back earlier traces when ownership changes after insertion', async () => {
    const owner = await EvalFactory.create();
    const recipient = await EvalFactory.create();
    await owner.appendTraces([trace('ownership-conflict-owner')]);
    const db = await getDb();
    // Change ownership during insertion so the trace import must check the stored owner.
    await db.run(sql`CREATE TRIGGER trace_import_ownership_conflict AFTER INSERT ON traces
        WHEN NEW.trace_id = 'ownership-conflict-new'
        BEGIN
          UPDATE traces SET evaluation_id = (
            SELECT evaluation_id FROM traces WHERE trace_id = 'ownership-conflict-owner'
          ) WHERE trace_id = NEW.trace_id;
        END`);
    try {
      const freshId = randomUUID();
      await expect(
        recipient.appendTraces([trace(freshId), trace('ownership-conflict-new')]),
      ).resolves.toBe(false);
      expect(await getTraceStore().getTrace(freshId)).toBeNull();
      expect(await getTraceStore().getTrace('ownership-conflict-new')).toBeNull();
      expect(await getTraceStore().getTracesByEvaluation(recipient.id)).toEqual([]);
    } finally {
      await db.run(sql`DROP TRIGGER trace_import_ownership_conflict`);
    }
  });

  it('deduplicates repeated span IDs within a single imported trace', async () => {
    const eval_ = await EvalFactory.create();
    const traceId = randomUUID();
    const withDuplicateSpan = trace(traceId);
    withDuplicateSpan.spans = [
      withDuplicateSpan.spans[0],
      { ...withDuplicateSpan.spans[0], name: 'duplicate-span-id' },
    ];

    await expect(eval_.appendTraces([withDuplicateSpan])).resolves.toBe(true);
    const stored = await getTraceStore().getTrace(traceId, { sanitizeAttributes: false });
    expect(stored?.spans).toHaveLength(1);
    expect(stored?.spans[0]).toMatchObject({ spanId: 'span-1', name: 'provider call' });
  });

  it('keeps concurrent imports of the same trace idempotent', async () => {
    const eval_ = await EvalFactory.create();
    const traceId = randomUUID();

    await expect(
      Promise.all([eval_.appendTraces([trace(traceId)]), eval_.appendTraces([trace(traceId)])]),
    ).resolves.toEqual([true, true]);
    expect(await getTraceStore().getTrace(traceId)).toMatchObject({
      traceId,
      spans: [{ spanId: 'span-1' }],
    });
  });

  it('notifies watchers after a successful append so live viewers refetch traces', async () => {
    const eval_ = await EvalFactory.create();
    const traceId = randomUUID();
    const notifySpy = vi.spyOn(evalMutation, 'notifyEvaluationChanged');

    await expect(eval_.appendTraces([trace(traceId)])).resolves.toBe(true);
    expect(notifySpy).toHaveBeenCalledWith(eval_.id);
  });

  it('does not notify watchers when an append is rejected as cross-eval', async () => {
    const firstEval = await EvalFactory.create();
    const secondEval = await EvalFactory.create();
    const traceId = randomUUID();
    await firstEval.appendTraces([trace(traceId)]);

    const notifySpy = vi.spyOn(evalMutation, 'notifyEvaluationChanged');
    await expect(secondEval.appendTraces([trace(traceId)])).resolves.toBe(false);
    expect(notifySpy).not.toHaveBeenCalledWith(secondEval.id);
  });

  it('rejects an absent destination and duplicate trace IDs before writing', async () => {
    const batch = [trace(randomUUID())];
    await api.post('/api/eval/missing-eval/traces').send(batch).expect(404);
    const { id } = await EvalFactory.create();
    await api
      .post(`/api/eval/${id}/traces`)
      .send([...batch, ...batch])
      .expect(400);
    expect(await getTraceStore().getTracesByEvaluation(id)).toEqual([]);
  });
});
