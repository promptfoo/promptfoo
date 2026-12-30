import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getDb, getDbSignalPath } from '../../src/database';
import { readSignalEvalId } from '../../src/database/signal';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import EvalResult from '../../src/models/evalResult';
import { generateIdFromPrompt } from '../../src/models/prompt';
import { evaluateWithSource } from '../../src/node';
import { loadApiProviders } from '../../src/providers/index';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { createApp } from '../../src/server/server';
import { ResultFailureReason } from '../../src/types';
import { setConfigDirectoryPath } from '../../src/util/config/manage';
import { clearStandaloneEvalCache } from '../../src/util/database';
import { STRIPPED_TABLE_CELL_PROMPT } from '../../src/util/eval/evalTableUtils';
import invariant from '../../src/util/invariant';
import { oldStyleEval } from '../factories/data/eval/database_records';
import {
  createCompletedPrompt,
  createEvaluateResult,
  createEvaluateSummaryV2,
} from '../factories/eval';
import EvalFactory from '../factories/evalFactory';
import { clearEvalTables } from '../util/evalDb';
import { setupTestServer } from '../util/testServer';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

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

it.each([undefined, 0])(
  'replays a saved environment-selected provider with prompt index %s',
  async (promptIndex) => {
    onTestFinished(mockProcessEnv({ REPLAY_FIXTURE_PROVIDER: 'echo' }));
    const original = { raw: 'original', label: 'original' };
    const saved = await Eval.create(
      { providers: [{ id: '{{ env.REPLAY_FIXTURE_PROVIDER }}' }] },
      [original],
      { completedPrompts: [{ ...original, provider: 'echo' }] },
    );

    const response = await api.post('/api/eval/replay').send({
      evaluationId: saved.id,
      promptIndex,
      prompt: 'edited replay',
    });
    expect(response.status).toBe(200);
    expect(response.body.output).toBe('edited replay');
  },
);

it('checks the authored prompt ID even when several definitions share a label hash', async () => {
  const original = { id: 'question-1', label: 'Readable', raw: 'First question' };
  const other = { ...original, id: 'question-2', raw: 'Different question' };
  const hash = generateIdFromPrompt(original);
  const request = async (selector: string, prompts = [other, original]) => {
    const saved = await Eval.create(
      { providers: [{ id: 'echo', prompts: [selector] }], prompts },
      prompts,
      { completedPrompts: [{ ...original, id: hash, provider: 'echo' }] },
    );

    return api
      .post('/api/eval/replay')
      .send({ evaluationId: saved.id, promptIndex: 0, prompt: 'edited' });
  };
  expect((await request(original.id)).body.output).toBe('edited');
  expect((await request('question-*')).status).toBe(200);
  expect((await request(other.id)).status).toBe(400);
  expect((await request(hash)).status).toBe(400);
  expect((await request(hash, [])).status).toBe(400);
  const ambiguous = [original, { ...original, id: 'another-id' }];
  expect((await request(original.id, ambiguous)).status).toBe(400);
  expect((await request(original.label, ambiguous)).status).toBe(200);
});

it('applies saved label and ID prompt overrides before provider filters on replay', async () => {
  const prompt = { id: 'current', label: 'Readable', raw: 'Original' };
  const replay = async (
    providerPromptMap: Record<string, string[]>,
    instance: string[],
    label = 'named',
  ) => {
    const config = {
      providers: [{ id: 'echo', label, prompts: instance }],
      prompts: [prompt],
      providerPromptMap,
    };
    const saved = await Eval.create(config, [prompt], {
      completedPrompts: [{ ...prompt, id: generateIdFromPrompt(prompt), provider: label }],
    });

    return api
      .post('/api/eval/replay')
      .send({ evaluationId: saved.id, promptIndex: 0, prompt: 'edited' });
  };
  const allowed = [prompt.id];
  expect((await replay({ named: allowed, echo: [] }, ['legacy'])).body.output).toBe('edited');
  expect((await replay({ named: [], echo: allowed }, allowed)).status).toBe(400);
  expect((await replay({ echo: [] }, allowed)).status).toBe(400);
  expect((await replay({ echo: allowed }, [], 'toString')).status).toBe(200);
  expect((await replay({ unrelated: [] }, allowed)).status).toBe(200);
  expect((await replay({ unrelated: allowed }, [])).status).toBe(400);
});

it('sends a replay only to the HTTP destination bound by the saved suite', async () => {
  const requests: { url?: string; authorization?: string; tenant?: string | string[] }[] = [];
  const target = createServer((req, res) => {
    requests.push({
      url: req.url,
      authorization: req.headers.authorization,
      tenant: req.headers['x-tenant'],
    });
    req.pipe(res);
  }).listen(0, '127.0.0.1');
  await once(target, 'listening');
  onTestFinished(() => new Promise<void>((resolve) => target.close(() => resolve())));
  const address = target.address();
  invariant(address && typeof address !== 'string', 'Expected a loopback listener');
  const base = `http://127.0.0.1:${address.port}`;
  const url = `${base}/saved`;
  onTestFinished(mockProcessEnv({ REPLAY_URL: `${base}/wrong`, PF_TOKEN: 'ambient' }));
  const original = { raw: 'original', label: 'original' };
  const saved = await Eval.create(
    {
      providers: [
        {
          id: 'http',
          env: { OPENAI_ORGANIZATION: 'provider' },
          config: {
            url: '{{ env.REPLAY_URL }}',
            method: 'POST',
            body: '{{prompt}}',
            headers: {
              Authorization: 'Bearer {{ env.PF_TOKEN }}',
              'X-Tenant': '{{ env.OPENAI_ORGANIZATION }}',
            },
          },
        },
      ],
      env: { REPLAY_URL: url, PF_TOKEN: 'suite-fixture', OPENAI_ORGANIZATION: 'suite' },
    },
    [original],
    { completedPrompts: [{ ...original, provider: url }] },
  );

  const response = await api.post('/api/eval/replay').send({
    evaluationId: saved.id,
    promptIndex: 0,
    prompt: 'edited replay',
  });
  expect(response.status).toBe(200);
  expect(requests).toEqual([
    { url: '/saved', authorization: 'Bearer suite-fixture', tenant: 'provider' },
  ]);
  expect(JSON.stringify(response.body)).not.toContain('suite-fixture');
  expect(response.body.output).toBe('edited replay');
});

it('binds mutable file targets to the persisted result even when the label stays the same', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'promptfoo-replay-'));
  onTestFinished(() => rm(directory, { force: true, recursive: true }));
  const requests: string[] = [];
  const target = createServer((req, res) => {
    requests.push(req.url!);
    req.pipe(res);
  }).listen(0, '127.0.0.1');
  await once(target, 'listening');
  onTestFinished(() => new Promise<void>((resolve) => target.close(() => resolve())));
  const address = target.address();
  invariant(address && typeof address !== 'string', 'Expected a loopback listener');
  const base = `http://127.0.0.1:${address.port}`;
  const file = join(directory, 'providers.json');
  const update = (url: string) =>
    writeFile(
      file,
      JSON.stringify({
        id: 'http',
        label: 'Saved',
        config: { url, method: 'POST', body: '{{prompt}}' },
      }),
    );
  const prompt = { label: 'question', raw: 'original' };
  const saved = await Eval.create({ providers: [`file://${file}`] }, [prompt], {
    completedPrompts: [{ ...prompt, provider: 'Saved' }],
  });

  const request = (promptIndex?: number) =>
    api
      .post('/api/eval/replay')
      .send({ evaluationId: saved.id, promptIndex, testIndex: 99, prompt: 'edited' });
  await update(base + '/saved');
  expect((await request(0)).status).toBe(400); // No recorded identity yet.
  const original = {
    promptIdx: 0,
    testIdx: 0,
    prompt,
    promptId: 'question',
    testCase: {},
    vars: {},
    provider: {
      id: base + '/saved',
      label: 'Saved',
      config: { url: base + '/saved', method: 'POST', body: '{{prompt}}' },
    },
    success: true,
    score: 1,
    latencyMs: 1,
    failureReason: ResultFailureReason.NONE,
    namedScores: {},
    cost: 0,
  };
  await saved.addResult(original);
  expect((await request(0)).body.output).toBe('edited');
  await update(base + '/other');
  expect((await request(0)).status).toBe(400);
  expect((await request()).status).toBe(400);
  // A conflicting scanner result anywhere in the column also blocks a replay.
  await update(base + '/saved');
  await saved.addResult({ ...original, testIdx: 1, metadata: { codexSecurity: {} } });
  expect((await request(0)).status).toBe(400);
  expect(requests).toEqual(['/saved']);
});

async function replayTargets() {
  const calls: Array<{ host?: string; authorization?: string }> = [];
  const listen = async () => {
    const server = createServer((req, res) => {
      calls.push({ host: req.headers.host, authorization: req.headers.authorization });
      req.resume();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'fixture' } }] }));
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    invariant(address && typeof address !== 'string', 'Expected a loopback listener');
    return `127.0.0.1:${address.port}`;
  };
  const first = await listen();
  const other = await listen();
  return { calls, first, other };
}

it.each(['openai', 'raw HTTP', 'inline HTTP request file'])(
  'binds a mutable %s endpoint even when both the stored ID and label stay unchanged',
  async (transport) => {
    const directory = await mkdtemp(join(tmpdir(), 'promptfoo-replay-'));
    onTestFinished(() => rm(directory, { force: true, recursive: true }));
    const { calls, first, other } = await replayTargets();
    const inline = transport === 'inline HTTP request file';
    const file = join(directory, inline ? 'request.txt' : 'provider.json');
    const model = transport === 'openai';
    const update = (host: string) => {
      const request = `POST /ask HTTP/1.1\r\nHost: ${host}\r\n\r\n{{prompt}}`;
      const config = model ? { apiBaseUrl: `http://${host}/v1` } : { request };
      const provider = { id: model ? 'openai:chat:gpt-4o' : 'http', label: 'Saved', config };
      return writeFile(file, inline ? request : JSON.stringify(provider));
    };
    await update(first);
    const reference = `file://${file}`;
    const saved = await evaluateWithSource(
      {
        providers: [inline ? { id: 'http', config: { request: reference } } : reference],
        env: { OPENAI_API_KEY: 'suite-fixture', OPENAI_BASE_URL: `http://${first}/fallback` },
        prompts: ['original'],
        tests: [{ vars: {} }],
        writeLatestResults: true,
        sharing: false,
      },
      { cache: false, showProgressBar: false, eventSource: 'library' },
    );

    const replay = () =>
      api.post('/api/eval/replay').send({
        evaluationId: saved.id,
        promptIndex: 0,
        prompt: 'edited',
      });
    expect((await replay()).status).toBe(inline ? 400 : 200);
    await update(other);
    const blocked = await replay();
    expect(blocked.status).toBe(400);
    expect(JSON.stringify(blocked.body)).not.toContain('suite-fixture');
    const expected = { host: first, authorization: model ? 'Bearer suite-fixture' : undefined };
    expect(calls).toEqual(inline ? [expected] : [expected, expected]);
  },
);

it.each(['raw Host', 'ambient endpoint', 'saved endpoint', 'test provider', 'provider output'])(
  'only sends a replay to the original inline target with %s',
  async (source) => {
    const { calls, first, other } = await replayTargets();
    const model = source.endsWith('endpoint');
    const raw = source === 'raw Host';
    const endpoint = `http://${first}/v1`;
    vi.stubEnv('REPLAY_ENDPOINT', endpoint);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const config = model
      ? { apiBaseUrl: '{{ env.REPLAY_ENDPOINT }}' }
      : raw
        ? {
            request:
              'POST /ask HTTP/1.1\r\nHost: {{host}}\r\nAuthorization: Bearer {{env.OPENAI_API_KEY}}\r\n\r\n{{prompt}}',
          }
        : { url: `http://${other}`, method: 'POST', body: '{{prompt}}' };
    const savedEndpoint = source === 'saved endpoint';
    const saved = await evaluateWithSource(
      {
        providers: [{ id: model ? 'openai:chat:gpt-4o' : 'http', config }],
        env: {
          OPENAI_API_KEY: 'suite-fixture',
          OPENAI_BASE_URL: endpoint,
          ...(savedEndpoint && { REPLAY_ENDPOINT: endpoint }),
        },
        prompts: ['original'],
        tests: [
          {
            vars: { host: first },
            ...(source === 'test provider' && {
              provider: { id: () => 'echo', callApi: async () => ({ output: 'local' }) },
            }),
            ...(source === 'provider output' && { providerOutput: 'recorded' }),
          },
        ],
        writeLatestResults: true,
        sharing: false,
      },
      { cache: false, showProgressBar: false, eventSource: 'library' },
    );

    expect((await saved.toEvaluateSummary()).results[0].success).toBe(true);
    const expected = { host: first, authorization: 'Bearer suite-fixture' };
    expect(calls.splice(0)).toEqual(raw || model ? [expected] : []);
    vi.stubEnv('REPLAY_ENDPOINT', `http://${other}/v1`);
    const replay = await api.post('/api/eval/replay').send({
      evaluationId: saved.id,
      testIndex: 0,
      promptIndex: 0,
      prompt: 'edited',
      variables: { host: other },
    });
    expect(replay.status).toBe(savedEndpoint ? 200 : 400);
    expect(calls).toEqual(savedEndpoint ? [expected] : []);
    expect(JSON.stringify(replay.body)).not.toContain('suite-fixture');
  },
);

it('keeps saved credentials outside edited prompts and variables', async () => {
  const secret = 'synthetic-saved-credential';
  const saved = await evaluateWithSource(
    {
      providers: ['echo'],
      prompts: ['original'],
      tests: [{ vars: {} }],
      env: { OPENAI_API_KEY: secret },
      writeLatestResults: true,
      sharing: false,
    },
    { cache: false, showProgressBar: false, eventSource: 'library' },
  );

  const replay = (prompt: string, variables?: Record<string, unknown>) =>
    api
      .post('/api/eval/replay')
      .send({ evaluationId: saved.id, promptIndex: 0, prompt, variables });
  for (const [prompt, variables] of [
    ['{{env.OPENAI_API_KEY}}', {}],
    ['{{question}}', { question: '{{env.OPENAI_API_KEY}}' }],
    ['{"text":"\\u007b\\u007benv.OPENAI_API_KEY}}"}', {}],
    ['{% set key = env.OPENAI_API_KEY %}{{key}}', {}],
    ['{"text":"{\\u0025 include file %}"}', {}],
    ['{{question}}', { question: 'file://untrusted.js' }],
  ] as const) {
    const response = await replay(prompt, variables);
    expect(JSON.stringify(response.body)).not.toContain(secret);
    expect(response.status).toBe(400);
  }
  const valid = await replay('Hello {{ name }}', { name: 'World' });
  expect(valid.status).toBe(200);
  expect(valid.body.output).toBe('Hello World');
});

it('refuses an implicit model endpoint before sending a saved key to the current gateway', async () => {
  const { calls, first, other } = await replayTargets();
  vi.stubEnv('OPENAI_BASE_URL', 'http://' + first);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const saved = await evaluateWithSource(
    {
      providers: ['openai:chat:gpt-4o'],
      prompts: ['original'],
      tests: [{ vars: {} }],
      env: { OPENAI_API_KEY: 'suite-fixture' },
      writeLatestResults: true,
      sharing: false,
    },
    { cache: false, showProgressBar: false, eventSource: 'library' },
  );

  expect(calls.splice(0)).toEqual([{ host: first, authorization: 'Bearer suite-fixture' }]);
  vi.stubEnv('OPENAI_BASE_URL', 'http://' + other);
  const replay = await api.post('/api/eval/replay').send({
    evaluationId: saved.id,
    promptIndex: 0,
    prompt: 'edited',
  });
  expect(calls).toEqual([]);
  expect(replay.status).toBe(400);
});

it.each(['ambient', 'suite', 'provider'])(
  'checks the original model gateway when its %s setting could be overridden',
  async (scope) => {
    const id = 'openai:chat:gpt-4.1';
    const gateway = 'https://gateway.invalid/v1';
    const destinations: string[] = [];
    vi.spyOn(OpenAiChatCompletionProvider.prototype, 'callApi').mockImplementation(async function (
      this: OpenAiChatCompletionProvider,
    ) {
      destinations.push(this.getApiUrl());
      return { output: 'fixture' };
    });
    vi.stubEnv('OPENAI_API_KEY', 'synthetic-gateway-key');
    vi.stubEnv('OPENAI_BASE_URL', gateway);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const env = { OPENAI_BASE_URL: gateway };
    const saved = await evaluateWithSource(
      {
        providers: [scope === 'provider' ? { id, env } : id],
        ...(scope === 'suite' && { env }),
        prompts: ['original'],
        tests: [{ vars: {} }],
        writeLatestResults: true,
        sharing: false,
      },
      { cache: false, showProgressBar: false, eventSource: 'library' },
    );

    expect(destinations.splice(0)).toEqual([gateway]);
    vi.stubEnv('OPENAI_BASE_URL', undefined);
    if (scope !== 'ambient') {
      vi.stubEnv('OPENAI_API_HOST', 'changed.invalid');
    }
    const response = await api.post('/api/eval/replay').send({
      evaluationId: saved.id,
      promptIndex: 0,
      prompt: 'edited',
    });
    if (scope === 'ambient') {
      expect(destinations).toEqual([]);
      expect(response.status).toBe(400);
      expect(response.body.error).toContain('original model endpoint');
    } else {
      expect(destinations).toEqual([gateway]);
      expect(response.status).toBe(200);
    }
  },
);

it('refuses an unverifiable Azure destination even when no environment was saved', async () => {
  const { calls, first, other } = await replayTargets();
  vi.stubEnv('AZURE_API_KEY', 'synthetic-azure-key');
  vi.stubEnv('AZURE_API_BASE_URL', 'http://' + first);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const saved = await evaluateWithSource(
    {
      providers: [{ id: 'azure:chat:fixture' }],
      prompts: ['original'],
      tests: [{ vars: {} }],
      writeLatestResults: true,
      sharing: false,
    },
    { cache: false, showProgressBar: false, eventSource: 'library' },
  );

  expect(calls.splice(0).map(({ host }) => host)).toEqual([first]);
  vi.stubEnv('AZURE_API_BASE_URL', 'http://' + other);
  const response = await api.post('/api/eval/replay').send({
    evaluationId: saved.id,
    promptIndex: 0,
    prompt: 'edited',
  });
  expect(calls).toEqual([]);
  expect(response.status).toBe(400);
});

it('does not reload a live Responses instance as Chat using its display ID', async () => {
  const { calls, first, other } = await replayTargets();
  const providers = await loadApiProviders(['openai:responses:gpt-4.1', 'echo'], {
    env: { OPENAI_BASE_URL: 'http://' + first },
  });
  vi.spyOn(providers[0], 'callApi').mockResolvedValue({ output: 'original' });
  const saved = await evaluateWithSource(
    {
      providers,
      prompts: ['original'],
      tests: [{ vars: {} }],
      env: { OPENAI_API_KEY: 'suite-fixture', OPENAI_BASE_URL: 'http://' + other },
      writeLatestResults: true,
      sharing: false,
    },
    { cache: false, showProgressBar: false, eventSource: 'library' },
  );

  const replay = (promptIndex: number) =>
    api.post('/api/eval/replay').send({
      evaluationId: saved.id,
      promptIndex,
      prompt: 'edited',
    });
  expect((await replay(0)).status).toBe(400);
  expect((await replay(1)).body.output).toBe('edited');
  expect(calls).toEqual([]);
});

it('distinguishes graders from per-call options anywhere in the selected column', async () => {
  const saved = await evaluateWithSource(
    {
      providers: ['echo'],
      prompts: ['original'],
      tests: [{ options: { provider: 'echo', repeat: 1 } }],
      writeLatestResults: true,
      sharing: false,
    },
    { cache: false, showProgressBar: false, eventSource: 'library' },
  );

  const replay = () =>
    api.post('/api/eval/replay').send({
      evaluationId: saved.id,
      testIndex: 0,
      promptIndex: 0,
      prompt: 'edited',
    });
  expect((await replay()).body.output).toBe('edited');
  const [original] = (await saved.toEvaluateSummary()).results;
  await saved.addResult({
    ...original,
    testIdx: 1,
    testCase: { options: { apiBaseUrl: 'https://original.invalid' } },
  });
  expect((await replay()).status).toBe(400);
});
