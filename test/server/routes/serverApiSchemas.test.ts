import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { VERSION } from '../../../src/constants';
import { getDb } from '../../../src/database';
import { configsTable } from '../../../src/database/tables';
import { cloudConfig } from '../../../src/globalConfig/cloud';
import { runDbMigrations } from '../../../src/migrate';
import Eval, * as evaluations from '../../../src/models/eval';
import * as defaults from '../../../src/providers/defaults';
import { createApp } from '../../../src/server/server';
import telemetry from '../../../src/telemetry';
import { ConfigSchemas } from '../../../src/types/api/configs';
import * as database from '../../../src/util/database';
import * as transport from '../../../src/util/fetch/index';
import { createCompletedPrompt, createEvaluateResult } from '../../factories/eval';
import { createMockProvider } from '../../factories/provider';
import { clearEvalTables } from '../../util/evalDb';
import { setupTestServer } from '../../util/testServer';

const api = setupTestServer(createApp, runDbMigrations);
const results = '/api/results';
const share = results + '/share';
const checkDomain = share + '/check-domain';
const lookup = (id: string) => api.post(share).send({ id });

function save(config: Parameters<typeof Eval.create>[0], raw = 'Hello') {
  const prompt = createCompletedPrompt(raw);
  return Eval.create(config, [prompt], { completedPrompts: [prompt], author: 'tester' });
}

beforeEach(() => clearEvalTables(database.clearStandaloneEvalCache));
afterEach(() => {
  cloudConfig.delete();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('uses default targets when the server has no provider config', async () => {
  await api
    .get('/api/providers/config-status')
    .expect(200, { success: true, data: { hasCustomConfig: false } });
});

it('rejects invalid config saves and returns the private payload only for the selected ID and type', async () => {
  const root = '/api/configs';
  const post = (body: object) => api.post(root).send(body);
  const config = { prompts: ['Hello {{name}}'], env: { API_KEY: 'config-canary' } };
  const selected = { name: 'Selected', type: 'eval', config };
  await (await getDb()).delete(configsTable);
  for (const patch of [
    { name: undefined },
    { name: '' },
    { type: undefined },
    { config: undefined },
    { config: null },
  ]) {
    const { body } = await post({ ...selected, ...patch }).expect(400);
    expect(body.error).toContain(Object.keys(patch)[0]);
  }
  await api.get(root).expect(200, { configs: [] });
  await api.get(root + '?type=').expect(400);

  await post({ name: 'First', type: 'eval', config: {} }).expect(200);
  await post({ name: 'Attack', type: 'redteam', config: { env: config.env } }).expect(200);
  const created = await post(selected).expect(200);
  expect(created.text).not.toContain('config-canary');
  const saved = ConfigSchemas.Create.Response.parse(created.body);
  const list = await api.get(root).expect(200);
  const { configs } = ConfigSchemas.List.Response.parse(list.body);
  expect(configs).toHaveLength(3);
  expect(configs).toContainEqual(
    expect.objectContaining({ ...saved, type: 'eval', name: 'Selected' }),
  );
  expect(configs).toContainEqual(expect.objectContaining({ type: 'redteam', name: 'Attack' }));
  expect(list.text).not.toContain('config-canary');
  for (const [suffix, schema] of [
    ['?type=redteam', ConfigSchemas.List.Response],
    ['/redteam', ConfigSchemas.ListByType.Response],
  ] as const) {
    const filtered = await api.get(root + suffix).expect(200);
    expect(schema.parse(filtered.body).configs).toMatchObject([{ name: 'Attack' }]);
    expect(filtered.text).not.toContain('config-canary');
  }
  const detail = await api.get(root + '/eval/' + saved.id).expect(200);
  expect(ConfigSchemas.Get.Response.parse(detail.body)).toMatchObject({ ...saved, ...selected });
  await api.get(root + '/redteam/' + saved.id).expect(404, { error: 'Config not found' });
  await api.get(root + '/unknown').expect(200, { configs: [] });
});

it('reports the installed version on the local health endpoint', async () => {
  await api.get('/health').expect(200, { status: 'OK', version: VERSION });
});

it('reports the configured remote health failure only when generation is enabled', async () => {
  const remote = vi
    .spyOn(transport, 'fetchWithTimeout')
    .mockResolvedValue(new Response(null, { status: 503, statusText: 'Unavailable' }));
  vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', 'https://remote.example/generate');
  vi.stubEnv('PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION', 'false');
  vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');
  await api.get('/api/remote-health').expect(200, {
    status: 'DISABLED',
    message: 'remote generation and grading are disabled',
  });
  expect(remote).not.toHaveBeenCalled();
  vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'false');
  await api.get('/api/remote-health').expect(200, {
    status: 'ERROR',
    message: 'Failed to connect: 503 Unavailable',
  });
  expect(remote.mock.calls[0][0]).toBe('https://remote.example/health');
});

it('filters results by type and dataset and includes provider labels only for a literal true', async () => {
  const summaries = vi.spyOn(evaluations, 'getEvalSummaries');
  for (const query of [{ type: 'sideways' }, { datasetId: '' }]) {
    const rejected = await api.get(results).query(query).expect(400);
    expect(rejected.body.error).toContain(Object.keys(query)[0]);
  }
  expect(summaries).not.toHaveBeenCalled();

  const tests = [{ description: 'shared dataset' }];
  const providers = [{ id: 'echo', label: 'First' }];
  const selected = await save({ tests, providers, redteam: {} });
  await save({ tests, providers });
  await save({ redteam: {}, providers });
  const datasetId = (await Eval.findById(selected.id))!.datasetId;
  const filtered = await api
    .get(results)
    .query({ type: 'redteam', datasetId, includeProviders: 'true' })
    .expect(200);
  expect(filtered.body.data).toMatchObject([{ evalId: selected.id, datasetId, providers }]);
  for (const includeProviders of ['false', '1', 'yes', undefined]) {
    const all = await api.get(results).query({ includeProviders }).expect(200);
    expect(all.body.data).toMatchObject([{ providers: [] }, { providers: [] }, { providers: [] }]);
  }
});

it('returns an error envelope for a missing result', async () => {
  await api.get(results + '/missing-eval').expect(404, { error: 'Result not found' });
});

it('redacts the SAS token in both result and dataset views and resolves the listed dataset to its prompts', async () => {
  const selected = await save({ tests: 'az://account/container/tests.yaml?sp=r&sig=azure-secret' });
  await save({ tests: 'other.yaml' }, 'Other');
  const redacted = 'az://account/container/tests.yaml?sp=r&sig=%5BREDACTED%5D';
  const result = await api.get(results + '/' + selected.id).expect(200);
  expect(result.body.data.config.tests).toBe(redacted);
  const datasets = await api.get('/api/datasets').expect(200);
  const dataset = datasets.body.data.find(
    (d: { recentEvalId: string }) => d.recentEvalId === selected.id,
  );
  expect(dataset.testCases).toBe(redacted);
  const found = await api.get('/api/prompts/' + dataset.id).expect(200);
  expect(found.body.data).toMatchObject([
    { prompt: { raw: 'Hello' }, evals: [{ id: selected.id, datasetId: dataset.id }] },
  ]);
});

it('rejects malformed prompt hashes before querying storage', async () => {
  const fetch = vi.spyOn(database, 'getPromptsForTestCasesHash');
  for (const hash of ['a'.repeat(63), 'g'.repeat(64), '../'.padEnd(64, 'a')]) {
    const invalid = await api.get('/api/prompts/' + encodeURIComponent(hash)).expect(400);
    expect(invalid.body.error).toContain('sha256hash');
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('loads history for the requested description and tag', async () => {
  const description = 'deployment';
  const tags = { env: 'prod' };
  const selected = await save({ description, tags });
  await save({ description, tags: { region: 'prod' } });
  await save({ description, tags: { env: 'staging' } });
  await save({ description: 'backup', tags });
  const result = await api
    .get('/api/history?tagName=env&tagValue=prod&description=deployment')
    .expect(200);
  expect(result.body.data).toMatchObject([{ evalId: selected.id, description }]);
});

it('rejects missing share IDs before a lookup, including a literal undefined query value', async () => {
  const find = vi.spyOn(Eval, 'findById');
  for (const invalid of [
    api.get(checkDomain),
    api.get(checkDomain + '?id='),
    api.get(checkDomain + '?id=undefined'),
    api.post(share).send({}),
  ]) {
    const response = await invalid.expect(400);
    expect(response.body.error).toContain('id');
  }
  expect(find).not.toHaveBeenCalled();
});

it('uploads the selected evaluation to its saved host and returns the authenticated URL', async () => {
  vi.stubEnv('PROMPTFOO_DISABLE_SHARING', 'false');
  const domain = 'https://user:pass@view.example';
  const upload = 'https://upload.example';
  const selected = await save({ sharing: { appBaseUrl: domain, apiBaseUrl: upload } });
  const response = { output: 'Selected answer' };
  await selected.addResult(createEvaluateResult({ response }));
  await save({ sharing: { appBaseUrl: 'https://other.example' } });
  const check = () => api.get(checkDomain).query({ id: selected.id });
  const fallback = 'https://fallback.example';
  vi.stubEnv('PROMPTFOO_REMOTE_APP_BASE_URL', fallback);
  const noView = await save({});
  await api
    .get(checkDomain)
    .query({ id: noView.id })
    .expect(200, { domain: fallback, isCloudEnabled: false });
  await check().expect(200, { domain, isCloudEnabled: false });
  vi.stubEnv('PROMPTFOO_REMOTE_APP_BASE_URL', undefined);
  const send = vi
    .spyOn(transport, 'fetchWithProxy')
    .mockImplementation(async () => Response.json({ id: 'remote' }));
  const find = vi.spyOn(Eval, 'findById');
  await lookup(selected.id).expect(200, { url: domain + '/eval/remote' });
  expect(find).toHaveBeenCalledTimes(1);
  expect(send.mock.calls.map(([url]) => url)).toEqual([
    upload + '/api/eval',
    upload + '/api/eval/remote/results',
  ]);
  expect(JSON.parse(String(send.mock.calls[1][1]?.body))).toMatchObject([{ response }]);
  cloudConfig.setAppUrl('https://cloud.example');
  cloudConfig.setApiKey('test-key');
  await check().expect(200, { domain: 'https://cloud.example', isCloudEnabled: true });
});

it('allows bursts of share requests and distinguishes missing records from database failures', async () => {
  const noEval = { error: 'Eval not found' };
  const send = vi
    .spyOn(transport, 'fetchWithProxy')
    .mockRejectedValue(new Error('unexpected upload'));
  for (let i = 0; i < 35; i++) {
    await lookup('missing-' + i).expect(404, noEval);
  }
  await api.get(checkDomain + '?id=missing').expect(404, noEval);
  vi.spyOn(Eval, 'findById').mockRejectedValue(new Error('sqlite: database is locked'));
  await lookup('eval-1').expect(500, { error: 'Failed to load eval for share' });
  expect(send).not.toHaveBeenCalled();
});

const generate = (body: object) => api.post('/api/dataset/generate').send(body);
it('rejects empty or malformed dataset inputs before loading a model', async () => {
  const load = vi
    .spyOn(defaults, 'getDefaultProviders')
    .mockRejectedValue(new Error('unexpected generation'));
  for (const [field, body] of [
    ['prompts', { prompts: [] }],
    ['prompts', { prompts: 'Prompt' }],
    ['prompts', { prompts: [null] }],
    ['tests', { prompts: ['Prompt'], tests: [null] }],
  ] as const) {
    const response = await generate(body).expect(400);
    expect(response.body.error).toContain(field);
  }
  expect(load).not.toHaveBeenCalled();
});

it('generates cases from prompt text with and without seed variables', async () => {
  const results = Array.from({ length: 15 }, (_, i) => ({ q: 'generated ' + i }));
  const model = createMockProvider();
  const providers = await defaults.getDefaultProviders();
  vi.spyOn(defaults, 'getDefaultProviders').mockResolvedValue({
    ...providers,
    synthesizeProvider: model,
  });
  const prompts = [
    { raw: 'First {{q}}' },
    { raw: 'Second {{q}}', label: 'custom-label', extra: 'kept' },
  ];
  for (const [body, inputs] of [
    [{ prompts, tests: [{ vars: { q: 'existing question' } }] }, ['First {{q}}', 'Second {{q}}']],
    [{ prompts: ['Only {{q}}'] }, ['Only {{q}}']],
  ] as const) {
    model.callApi
      .mockResolvedValueOnce({ output: { personas: ['Reviewer'] } })
      .mockResolvedValueOnce({ output: { vars: results } });
    await generate(body).expect(200, { results });
    const prompt = model.callApi.mock.lastCall![0];
    expect(prompt.includes('existing question')).toBe('tests' in body);
    for (const input of inputs) {
      expect(prompt).toContain(input);
    }
  }
});

const record = (event: string, properties?: object) =>
  api.post('/api/telemetry').send({ event, properties });
it('records telemetry primitives and arrays, rejecting unknown events and nested objects', async () => {
  const spy = vi.spyOn(telemetry, 'record').mockImplementation(() => {});
  const invalid = await record('not-real').expect(400);
  expect(invalid.body.error).toContain('event');
  const nested = await record('webui_action', { nested: { k: 'v' } }).expect(400);
  expect(nested.body.error).toContain('properties');
  expect(spy).not.toHaveBeenCalled();
  const properties = { text: 'hi', count: 3, flag: true, tags: ['a', 'b'] };
  await record('webui_action', properties).expect(200, { success: true });
  expect(spy).toHaveBeenCalledWith('webui_action', properties);
});

it('reports a telemetry failure to the client', async () => {
  vi.spyOn(telemetry, 'record').mockImplementation(() => {
    throw new Error('posthog down');
  });
  await record('webui_api', { route: '/api/results' }).expect(500, {
    error: 'Failed to process telemetry request',
  });
});

it('imports server DTO schemas without mutating the user config directory', () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-server-dto-import-'));
  const importProbe = `
      await import('./src/types/api/server.ts');
      await import('./src/telemetryEvents.ts');
    `;

  try {
    const result = spawnSync(process.execPath, ['--import', 'tsx', '-e', importProbe], {
      cwd: path.resolve(__dirname, '../../..'),
      encoding: 'utf8',
      env: {
        ...process.env,
        PROMPTFOO_CONFIG_DIR: configDir,
        PROMPTFOO_DISABLE_TELEMETRY: 'true',
      },
    });

    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(fs.readdirSync(configDir)).toEqual([]);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

it('serves a compact report and fetches the full matching row and tool list separately', async () => {
  const evaluation = await save({});
  const output = 'x'.repeat(20_000);
  await evaluation.addResult(
    createEvaluateResult({ testIdx: 1, promptIdx: 0, response: { output } }),
  );
  const url = results + '/' + evaluation.id;
  const { body } = await api
    .get(url + '?resultProjection=redteamReport&includeTraces=false')
    .expect(200);
  expect(body.data.traces).toBeUndefined();
  const [row] = body.data.results.results;
  expect(row.response.output).toBe(output.slice(0, 10240));
  const response = await api.get(url + '/rows/1/0?resultId=' + row.id).expect(200);
  expect(response.body.data.response.output).toBe(output);
  await api.get(url + '/rows/1/0?resultId=wrong').expect(404);
  await api.get(url + '/tools').expect(200, { data: [] });
});

it.each([
  '/rows/-1/0',
  '/rows/1/0.5',
  '/rows/0/0?resultId=',
  '/rows/0/0?legacyResultIndex=-1',
  '?includeTraces=oops',
  '?resultProjection=unknown',
])('rejects malformed report queries %s before lookup', async (path) => {
  await api.get(results + '/missing' + path).expect(400);
});

it('distinguishes missing report data from internal errors without leaking details', async () => {
  const url = results + '/' + (await save({})).id;
  const error = new Error('private-db-token');
  vi.spyOn(Eval, 'findById').mockRejectedValue(error);
  vi.spyOn(Eval, 'getReportTools').mockRejectedValue(error);
  vi.spyOn(Eval, 'getResultByIdAndIndices').mockRejectedValue(error);
  for (const suffix of ['', '/tools', '/rows/1/2']) {
    const response = await api.get(url + suffix).expect(500);
    expect(response.body.error).toBeTruthy();
    expect(response.text).not.toContain(error.message);
  }
});
