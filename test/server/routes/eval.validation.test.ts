import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as accounts from '../../../src/globalConfig/accounts';
import { cloudConfig } from '../../../src/globalConfig/cloud';
import { runDbMigrations } from '../../../src/migrate';
import Eval from '../../../src/models/eval';
import EvalResult from '../../../src/models/evalResult';
import { createApp } from '../../../src/server/server';
import * as transport from '../../../src/util/fetch/index';
import { createEvaluateResult } from '../../factories/eval';
import EvalFactory from '../../factories/evalFactory';
import { clearEvalTables } from '../../util/evalDb';
import { setupTestServer } from '../../util/testServer';
import { createTempDir, removeTempDir } from '../../util/utils';

vi.mock('../../../src/telemetry');

const api = setupTestServer(createApp, runDbMigrations);
const base = '/api/eval';
beforeEach(() => clearEvalTables());
afterEach(() => {
  vi.restoreAllMocks();
  cloudConfig.delete();
});

describe('invalid requests to eval endpoints', () => {
  it.each([
    ['/ab/metadata-keys', 'id'],
    ['/valid-id/metadata-values', 'key'],
    ['/valid-id/metadata-values?key=', 'key'],
    ['/job/not-a-uuid', 'id'],
    ['/valid-id/table?format=xml', 'format'],
    ['/valid-id/table?limit=1001', 'limit'],
    ['/valid-id/table?limit=1.5', 'limit'],
    ['/valid-id/table?offset=1.5', 'offset'],
  ])('rejects GET %s before looking up the missing record', async (path, field) => {
    const { body } = await api.get(base + path).expect(400);
    expect(body.error).toContain(field);
  });

  it.each([
    ['patch', '/valid-id/author', {}, 'author'],
    ['patch', '/valid-id/author', { author: 123 }, 'author'],
    ['patch', '/valid-id/author', { author: 'invalid' }, 'author'],
    ['patch', '/valid-id', { table: { head: 'invalid', body: [] } }, 'head'],
    ['post', '/valid-id/copy', { description: 123 }, 'description'],
    ['post', '/job', { prompts: ['hello'] }, 'providers'],
    ['post', '/job', { prompts: 'hello', providers: ['echo'] }, 'prompts'],
    ['post', '/replay', { prompt: 'test' }, 'evaluationId'],
    ['post', '/replay', { evaluationId: 'valid-id' }, 'prompt'],
    ['post', '/replay', { evaluationId: 'valid-id', prompt: '' }, 'prompt'],
  ] as const)('rejects %s %s with %j', async (method, path, payload, field) => {
    const { body } = await api[method](base + path)
      .send(payload)
      .expect(400);
    expect(body.error).toContain(field);
  });
});

it('rejects the entire deletion list before deleting any selected evaluation', async () => {
  const first = await EvalFactory.create();
  const other = await EvalFactory.create();
  for (const payload of [{}, { ids: [] }, { ids: [first.id, ''] }]) {
    const { body } = await api.delete(base).send(payload).expect(400);
    expect(body.error).toContain('ids');
  }
  expect(await Eval.findById(first.id)).toBeDefined();
  expect(await EvalResult.findManyByEvalId(first.id)).toHaveLength(2);
  await api
    .delete(base)
    .send({ ids: [first.id] })
    .expect(204);
  expect(await Eval.findById(first.id)).toBeUndefined();
  expect(await EvalResult.findManyByEvalId(first.id)).toEqual([]);
  expect(await Eval.findById(other.id)).toBeDefined();
  expect(await EvalResult.findManyByEvalId(other.id)).toHaveLength(2);
});

it('rejects a malformed results chunk before appending its first valid row', async () => {
  const target = await Eval.create({}, []);
  const other = await Eval.create({}, []);
  const valid = { ...createEvaluateResult(), id: 'first', evalId: other.id };
  const append = () => api.post(base + '/' + target.id + '/results');
  const missing = { promptIdx: 0, success: true, score: 1 };
  for (const [payload, field] of [
    [{ results: [] }, 'array'],
    [[missing], 'testIdx'],
    [[{ ...missing, testIdx: 0, promptIdx: -1 }], 'promptIdx'],
    [[valid, missing], 'testIdx'],
  ] as const) {
    const { body } = await append().send(payload).expect(400);
    expect(body.error).toContain(field);
  }
  expect(await EvalResult.findManyByEvalId(target.id)).toEqual([]);
  await append().send([valid]).expect(204);
  expect(await EvalResult.findManyByEvalId(target.id)).toMatchObject([{ id: 'first' }]);
  expect(await EvalResult.findManyByEvalId(other.id)).toEqual([]);
});

it('clears the stored author without initializing an account email', async () => {
  const record = await Eval.create({}, [], { author: 'old@example.com' });
  accounts.setUserEmail('');
  const setEmail = vi.spyOn(accounts, 'setUserEmail');
  await api
    .patch(base + '/' + record.id + '/author')
    .send({ author: '' })
    .expect(200);

  expect((await Eval.findById(record.id))?.author).toBeNull();
  expect(setEmail).not.toHaveBeenCalled();
});

it('saves the new author and initializes a missing user email only once', async () => {
  const record = await EvalFactory.create();
  accounts.setUserEmail('');
  for (const author of ['first@example.com', 'second@example.com', '']) {
    await api
      .patch(base + '/' + record.id + '/author')
      .send({ author })
      .expect(200, {
        message: 'Author updated successfully',
      });
    expect((await Eval.findById(record.id))?.author).toBe(author || null);
    expect(accounts.getUserEmail()).toBe('first@example.com');
  }
});

it.each([undefined, 'Requested copy'])(
  'copies the rows with description %s',
  async (description) => {
    const record = await Eval.create({}, [], { id: 'source' });
    for (const promptIdx of [0, 1]) {
      await record.addResult(
        createEvaluateResult({ promptIdx, response: { output: 'answer' + promptIdx } }),
      );
    }
    const { body } = await api
      .post(base + '/' + record.id + '/copy')
      .send({ description })
      .expect(201);
    expect(body.id).not.toBe(record.id);
    expect(body.distinctTestCount).toBe(1);
    expect((await Eval.findById(body.id))?.config.description).toBe(
      description ?? 'Evaluation (Copy)',
    );
    const rows = await EvalResult.findManyByEvalId(body.id);
    expect(rows.map((row) => row.response?.output).sort()).toEqual(['answer0', 'answer1']);
  },
);

it('returns 404 when the copy source is missing', async () => {
  await api
    .post(base + '/missing/copy')
    .send({})
    .expect(404, { error: 'Eval not found' });
});

it('accepts an empty update without changing the saved config', async () => {
  const record = await EvalFactory.create();
  await api
    .patch(base + '/' + record.id)
    .send({})
    .expect(200);
  expect((await Eval.findById(record.id))?.config).toEqual(record.config);
});

it('returns a JSON error when the config update fails', async () => {
  const record = await EvalFactory.create();
  vi.spyOn(Eval.prototype, 'save').mockRejectedValueOnce(new Error('write failed'));
  await api
    .patch(base + '/' + record.id)
    .send({ config: { description: 'edit' } })
    .expect(500, { error: 'Failed to update eval table' });
});

describe('replaying a saved provider', () => {
  const saved = 'promptfoo://provider/saved-target';
  const replay = (record: Eval, prompt: string, variables?: { name: string }) =>
    api
      .post(base + '/replay')
      .send({ evaluationId: record.id, prompt, variables })
      .expect(200);

  it.each([
    { provider: saved, url: 'https://provider.example' },
    {
      provider: {
        [saved]: { id: 'local-alias', prompts: [], config: { url: 'https://override.example' } },
      },
      url: 'https://override.example',
    },
  ])('overrides prompt filters and gets fresh responses from $url', async ({ provider, url }) => {
    cloudConfig.setApiKey('token');
    cloudConfig.setApiHost('https://cloud.example');
    const record = await Eval.create({ providers: [provider] }, []);
    vi.spyOn(transport, 'fetchWithProxy').mockImplementation(async (request) => {
      if (request === 'https://cloud.example/api/v1/providers/saved-target') {
        return Response.json({
          config: {
            id: 'http',
            prompts: ['other'],
            config: {
              url: 'https://provider.example',
              method: 'POST',
              body: { text: '{{prompt}}' },
              transformResponse: 'json.answer',
            },
          },
        });
      }
      throw new Error('Unexpected cloud request ' + request);
    });
    let requests = 0;
    vi.spyOn(transport, 'fetchWithRetries').mockImplementation(async (request, options) => {
      const { text } = JSON.parse(String(options?.body));
      const reply = request + ' ' + text + ' ' + ++requests;
      return Response.json({
        answer:
          requests === 1
            ? reply
            : {
                output: { reply },
                tokenUsage: { total: 3 },
                error: null,
              },
      });
    });
    const request = () => replay(record, 'hello {{name}}', { name: 'world' });
    expect((await request()).body.output).toBe(url + ' hello world 1');
    const { body } = await request();
    const output = { reply: url + ' hello world 2' };
    expect(body.output).toBe(JSON.stringify(output, null, 2));
    expect(body.response).toMatchObject({ output, tokenUsage: { total: 3 } });
    expect(body.error).toBeNull();
    expect((await Eval.findById(record.id))?.config.providers).toEqual([provider]);
  });

  it.each(['absolute', 'relative'])(
    'loads every provider in a saved %s file',
    async (reference) => {
      const directory = createTempDir();
      const path = join(directory, 'providers.json');
      try {
        writeFileSync(
          path,
          JSON.stringify([
            {
              id: './custom.cjs',
              label: 'First',
              prompts: ['other'],
              config: { settings: 'file://./settings.json' },
            },
            {
              id: 'http',
              label: 'Second',
              prompts: [],
              config: {
                url: 'https://second.example',
                method: 'POST',
                body: { text: '{{prompt}}' },
              },
            },
          ]),
        );
        writeFileSync(join(directory, 'settings.json'), JSON.stringify({ greeting: 'saved' }));
        writeFileSync(
          join(directory, 'custom.cjs'),
          [
            'module.exports = class {',
            '  constructor(options) { this.settings = options.config.settings; }',
            "  id() { return 'custom'; }",
            "  async callApi(prompt) { return { output: this.label + ' ' + this.settings.greeting + ' ' + prompt }; }",
            '};',
          ].join('\n'),
        );
        const record = await Eval.create(
          {
            providers: 'file://' + (reference === 'relative' ? './providers.json' : path),
            basePath: directory,
          },
          [],
        );
        const second = vi.spyOn(transport, 'fetchWithRetries').mockResolvedValue(Response.json({}));
        expect((await replay(record, 'hello world')).body.output).toBe('First saved hello world');
        expect(second).toHaveBeenCalled();
        const [url, options] = second.mock.calls[0];
        expect(url).toBe('https://second.example');
        expect(JSON.parse(String(options?.body))).toEqual({ text: 'hello world' });
      } finally {
        removeTempDir(directory);
      }
    },
  );
});

it('validates before updating and distinguishes a missing eval from a saved one', async () => {
  const payload = { config: { description: 'Updated' } };
  expect((await api.patch(base + '/missing-id').send({ table: 'not-a-table' })).status).toBe(400);
  const missing = await api.patch(base + '/missing-id').send(payload);
  expect(missing.status).toBe(404);
  expect(missing.body).toEqual({ error: 'Eval not found' });
  const record = await EvalFactory.create();
  expect((await api.patch(base + '/' + record.id).send(payload)).status).toBe(200);
  expect((await Eval.findById(record.id))?.config.description).toBe('Updated');
});
