import fs from 'node:fs';
import { tmpdir } from 'node:os';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cloudConfig } from '../../../src/globalConfig/cloud';
import logger, { globalLogCallback, setLogCallback } from '../../../src/logger';
import { runDbMigrations } from '../../../src/migrate';
import Eval from '../../../src/models/eval';
import * as node from '../../../src/node';
import { createApp } from '../../../src/server/server';
import { evalJobService } from '../../../src/server/services/evalJobService';
import * as azureBlob from '../../../src/util/azureBlob';
import * as transport from '../../../src/util/fetch/index';
import { createEvaluateSummaryV2 } from '../../factories/eval';
import { clearEvalTables } from '../../util/evalDb';
import { setupTestServer } from '../../util/testServer';
import { createDeferred } from '../../util/utils';

vi.mock('../../../src/telemetry');

const api = setupTestServer(createApp, runDbMigrations);
const suite = {
  prompts: ['hello {{name}}'],
  providers: ['echo'],
  tests: [{ vars: { name: 'world' } }],
};
const callback = globalLogCallback;
const summary = createEvaluateSummaryV2();

async function start(overrides = {}) {
  const { body } = await api
    .post('/api/eval/job')
    .send({ ...suite, ...overrides })
    .expect(200);
  return '/api/eval/job/' + body.id;
}

function waitForJob(path: string) {
  return vi.waitFor(async () => {
    const { body } = await api.get(path).expect(200);
    expect(body.status).not.toBe('in-progress');
    return body;
  });
}

beforeEach(() => clearEvalTables());
afterEach(() => {
  vi.restoreAllMocks();
  cloudConfig.delete();
  setLogCallback(callback);
});

it.each([
  { account: false, sharing: true, upload: true },
  { account: true, sharing: false, upload: false },
  { account: true, sharing: undefined, upload: true },
  { account: false, sharing: undefined, upload: false },
])(
  'shares a web job according to its override $sharing and account default $account',
  async ({ account, sharing, upload }) => {
    cloudConfig.setApiHost('https://cloud.example');
    cloudConfig.setApiKey('token');
    cloudConfig.setSharing(account);
    const send = vi
      .spyOn(transport, 'fetchWithProxy')
      .mockImplementation(async () => Response.json({ id: 'remote' }));
    const result = await waitForJob(await start({ sharing }));
    expect(result).toMatchObject({
      status: 'complete',
      result: { results: [{ response: { output: 'hello world' } }] },
    });
    expect(await Eval.findById(result.evalId)).toBeDefined();
    if (upload) {
      const rows = send.mock.calls.find(
        ([url]) => url === 'https://cloud.example/api/v1/results/remote/results',
      );
      expect(rows).toBeDefined();
      expect(JSON.parse(String(rows?.[1]?.body))).toMatchObject([
        { response: { output: 'hello world' } },
      ]);
    } else {
      expect(send.mock.calls.filter(([url]) => String(url).includes('/results'))).toEqual([]);
    }
  },
);

it('uses the scoped provider environment when executing a web job', async () => {
  const provider = {
    id: 'http',
    env: { TENANT_ID: 'tenant-a' },
    config: {
      url: 'https://target.example',
      method: 'POST',
      body: { tenant: '{{env.TENANT_ID}}', message: '{{prompt}}' },
    },
  };
  vi.spyOn(transport, 'fetchWithRetries').mockImplementation(async (_url, options) =>
    Response.json(JSON.parse(String(options?.body))),
  );
  const result = await waitForJob(await start({ providers: [provider] }));
  expect(result).toMatchObject({
    status: 'complete',
    result: { results: [{ response: { output: { tenant: 'tenant-a', message: 'hello world' } } }] },
  });
});

it.each([undefined, 'missing'])(
  'ignores an untrusted base path without a saved eval (%s)',
  async (sourceEvalId) => {
    const result = await waitForJob(await start({ sourceEvalId, basePath: tmpdir() }));
    expect(result.status).toBe('complete');
    expect((await Eval.findById(result.evalId))?.config.basePath).toBe(process.cwd());
  },
);

it.each([undefined, '/untrusted'])(
  'restores the saved base path and SAS token for reruns (requested path %s)',
  async (basePath) => {
    const tests = 'az://account/container/tests.yaml?sp=r&sig=azure-secret';
    const source = await Eval.create({ basePath: tmpdir(), tests }, [], { id: 'saved-eval' });
    const azure = vi
      .spyOn(azureBlob, 'readAzureBlobText')
      .mockResolvedValue('- vars: { name: Azure }');
    const result = await waitForJob(
      await start({
        basePath,
        sourceEvalId: source.id,
        tests: tests.replace('azure-secret', '%5BREDACTED%5D'),
      }),
    );
    expect(azure).toHaveBeenCalledWith(tests);
    expect(result).toMatchObject({
      status: 'complete',
      result: { results: [{ response: { output: 'hello Azure' } }] },
    });
    expect((await Eval.findById(result.evalId))?.config.basePath).toBe(tmpdir());
  },
);

it('validates known credential selectors and preserves scoped process variables', async () => {
  const evaluate = vi.spyOn(node, 'evaluateWithSource').mockResolvedValue(new Eval({}));
  await api
    .post('/api/eval/job')
    .send({ ...suite, env: { AWS_ACCESS_KEY_ID: null } })
    .expect(400);
  expect(evaluate).not.toHaveBeenCalled();
  const env = {
    AWS_PROFILE: 'scoped',
    AWS_ENDPOINT_URL_BEDROCK_RUNTIME: 'https://fixture.invalid',
    CUSTOM_EMPTY_MASK: '',
  };
  await waitForJob(
    await start({
      env: { ...env, AWS_USE_FIPS_ENDPOINT: false, CUSTOM_PORT: 1234, IS_TESTING: 'true' },
    }),
  );
  expect(evaluate.mock.calls[0][0].env).toEqual({
    ...env,
    AWS_USE_FIPS_ENDPOINT: 'false',
    CUSTOM_PORT: '1234',
  });
});

it('reports progress while evaluating and waits for the summary before publishing completion', async () => {
  const evaluation = createDeferred<Eval>();
  const result = createDeferred<typeof summary>();
  const record = new Eval({});
  const readSummary = vi.spyOn(record, 'toEvaluateSummary').mockReturnValue(result.promise);
  const evaluate = vi.spyOn(node, 'evaluateWithSource').mockReturnValue(evaluation.promise);

  const path = await start();
  const status = async () => (await api.get(path).expect(200)).body;
  expect(await status()).toEqual({ status: 'in-progress', progress: 0, total: 0, logs: [] });
  evaluate.mock.calls[0][1]?.progressCallback?.(2, 5, 0, {} as never, {} as never);
  const progress = { status: 'in-progress', progress: 2, total: 5, logs: [] };
  expect(await status()).toEqual(progress);
  evaluation.resolve(record);
  await vi.waitFor(() => expect(readSummary).toHaveBeenCalled());
  expect(await status()).toEqual(progress);
  result.resolve(summary);
  expect(await waitForJob(path)).toEqual({
    status: 'complete',
    evalId: record.id,
    result: summary,
    logs: [],
  });
});

it('publishes a failed job when its summary cannot be read', async () => {
  const record = new Eval({});
  vi.spyOn(record, 'toEvaluateSummary').mockRejectedValue(new Error('summary failed'));
  vi.spyOn(node, 'evaluateWithSource').mockResolvedValue(record);
  expect(await waitForJob(await start())).toEqual({
    status: 'error',
    logs: ['Error: summary failed'],
  });
});

describe.runIf(process.platform !== 'win32')('private job snapshots', () => {
  const stream = () => {
    const messages: string[] = [];
    setLogCallback((message) => messages.push(message));
    logger.error('stream control');
    expect(messages).toEqual(['stream control']);
    return messages;
  };

  it.each([
    [null, 'unavailable'],
    ['private malformed', 'invalid-json'],
    ['["private array"]', 'invalid-result'],
    ['"private string"', 'invalid-result'],
  ])(
    'reports a safe error for a damaged snapshot %s and recovers when restored',
    async (contents, category) => {
      const id = crypto.randomUUID();
      evalJobService.create(id);
      const open = vi.spyOn(fs, 'openSync');
      evalJobService.complete(id, summary, 'saved');
      const file = String(open.mock.calls[0][0]);
      open.mockRestore();
      const original = fs.readFileSync(file, 'utf8');
      expect(JSON.parse(original)).toEqual(summary);
      if (contents === null) {
        fs.unlinkSync(file);
      } else {
        fs.writeFileSync(file, contents);
      }

      const messages = stream();
      const error = vi.spyOn(logger, 'error');
      const get = () => api.get('/api/eval/job/' + id);
      const message = 'Failed to load eval job';
      await get()
        .expect(500, { error: message })
        .expect('Content-Type', /application\/json/);
      expect(error).toHaveBeenCalledWith(message, { error: { category } });
      expect(messages.join('\n')).toContain(message);
      expect(messages.join('\n')).not.toMatch(/ZodError|SyntaxError|private|readResult|ENOENT/);
      expect(messages.join('\n')).not.toContain(file);
      fs.writeFileSync(file, original, { mode: 0o600 });
      expect((await get().expect(200)).body).toMatchObject({ status: 'complete', result: summary });
    },
  );

  it('withholds the storage path from the job and streamed logs after a failed snapshot write', async () => {
    const messages = stream();
    vi.spyOn(node, 'evaluateWithSource').mockResolvedValue(new Eval({}));
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOSPC /private/path'), {
        code: 'ENOSPC',
        path: '/private/path',
      });
    });
    expect(await waitForJob(await start())).toEqual({
      status: 'error',
      logs: ['Error: Failed to store eval job result snapshot'],
    });
    expect(messages.join('\n')).not.toContain('/private/path');
  });
});

const secret = 'sk-test-12345678901234567890';

it('redacts credentials in failed job request logs', async () => {
  vi.spyOn(node, 'evaluateWithSource').mockRejectedValue(new Error('boom'));
  const error = vi.spyOn(logger, 'error');
  const path = await start({ tests: [{ vars: { apiKey: secret } }] });
  expect((await waitForJob(path)).status).toBe('error');
  expect(error.mock.calls).toContainEqual([
    'Failed to eval tests',
    expect.objectContaining({
      body: expect.objectContaining({
        ...suite,
        tests: [{ vars: { apiKey: '[REDACTED]' } }],
      }),
    }),
  ]);
  expect(JSON.stringify(error.mock.calls)).not.toContain(secret);
});
