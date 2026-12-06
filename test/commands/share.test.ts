import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import confirm from '@inquirer/confirm';
import { AbortPromptError, ExitPromptError } from '@inquirer/core';
import { Command } from 'commander';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { shareCommand } from '../../src/commands/share';
import { getDb } from '../../src/database';
import { modelAuditsTable } from '../../src/database/tables';
import { cloudConfig } from '../../src/globalConfig/cloud';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import ModelAudit from '../../src/models/modelAudit';
import * as defaults from '../../src/util/config/default';
import { createCompletedPrompt, createEvaluateResult } from '../factories/eval';
import { mockHttp } from '../providers/mockHttp';
import { clearEvalTables } from '../util/evalDb';
import { readUpload } from '../util/shareHttp';
import { createTempDir, removeTempDir, stripAnsi } from '../util/utils';

vi.mock('@inquirer/confirm');
vi.mock('../../src/logger');
const send = mockHttp('PROMPTFOO_CLOUD_');

const api = 'https://reports.example';
const app = 'https://view.example';
const withCredentials = 'https://reader:canary@view.example';
const loadConfig = defaults.loadDefaultConfig;
const originalExitCode = process.exitCode;
let directory: string;
function uploads() {
  return Promise.all(
    send.mock.calls
      .filter(([req]) => req.method === 'POST')
      .map(async ([req]) => ({ url: req.url, body: await readUpload(req) })),
  );
}

async function receive(req: Request) {
  return req.method === 'POST'
    ? Response.json({ id: 'remote-eval', remoteId: 'remote-scan' })
    : new Response(null, { status: 404 });
}

function useCloud() {
  vi.stubEnv('PROMPTFOO_REMOTE_API_BASE_URL', undefined);
  cloudConfig.setApiKey('key');
  cloudConfig.setApiHost(api);
  cloudConfig.setAppUrl(withCredentials);
  cloudConfig.setCurrentOrganization('org');
  cloudConfig.setCurrentTeamId('team', 'org');
  cloudConfig.setCurrentTeamId('foreign', 'other');
}

beforeAll(async () => {
  await runDbMigrations();
});

beforeEach(async () => {
  directory = createTempDir();
  onTestFinished(() => removeTempDir(directory));
  process.exitCode = 0;
  await clearEvalTables();
  await (await getDb()).delete(modelAuditsTable);
  cloudConfig.delete();
  vi.stubEnv('PROMPTFOO_REMOTE_API_BASE_URL', api);
  vi.stubEnv('PROMPTFOO_SHARING_APP_BASE_URL', withCredentials);
  vi.spyOn(defaults, 'loadDefaultConfig').mockImplementation(() => loadConfig(directory));
  vi.mocked(confirm).mockReset();
  send.mockImplementation(receive);
});

afterEach(() => {
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function saveEval(
  id: string,
  timestamp: number,
  { complete = true, sharing }: { complete?: boolean; sharing?: boolean } = {},
) {
  const prompt = createCompletedPrompt();
  const evaluation = await Eval.create({ sharing }, [prompt], {
    id,
    createdAt: new Date(timestamp),
    completedPrompts: complete ? [prompt] : [],
    author: 'author',
  });
  await evaluation.addResult(createEvaluateResult({ response: { output: id } }));
}

function saveScan(id: string, createdAt: number) {
  return new ModelAudit({ id, createdAt, modelPath: id + '.pkl' }).save();
}

function share(...args: string[]) {
  const program = new Command().exitOverride();
  shareCommand(program);
  return program.parseAsync(['share', ...args], { from: 'user' });
}

function messages(level: 'info' | 'error' = 'info') {
  return stripAnsi(vi.mocked(logger[level]).mock.calls.flat().join('\n'));
}

async function expectEvalUpload(id: string, url: string) {
  expect(await uploads()).toEqual([
    { url, body: expect.objectContaining({ id }) },
    {
      url: url + '/remote-eval/results',
      body: [expect.objectContaining({ response: expect.objectContaining({ output: id }) })],
    },
  ]);
}

describe('share', () => {
  it.each([
    { args: ['-y'], selected: 'eval-new', base: app },
    { args: ['older-id', '--show-auth'], selected: 'older-id', base: withCredentials },
  ])('uploads the selected eval for $args', async ({ args, selected, base }) => {
    await saveEval('eval-new', 3000);
    await saveScan('scan-middle', 2000);
    await saveEval('older-id', 1000);
    await share(...args);
    await expectEvalUpload(selected, api + '/api/eval');
    expect(messages()).toContain(`View results: ${base}/eval/remote-eval`);
    if (base === app) {
      expect(messages()).not.toContain('canary');
    }
    expect(process.exitCode).toBe(0);
  });

  it.each([
    { args: ['--yes'], selected: 'scan-new', base: app },
    { args: ['scan-old', '--show-auth'], selected: 'scan-old', base: withCredentials },
  ])('uploads the selected model audit for $args', async ({ args, selected, base }) => {
    await saveScan('scan-new', 3000);
    await saveEval('eval-middle', 2000);
    await saveScan('scan-old', 1000);
    await share(...args);
    expect(await uploads()).toEqual([
      {
        url: api + '/api/v1/model-audits/share',
        body: expect.objectContaining({ scanId: selected, modelPath: selected + '.pkl' }),
      },
    ]);
    expect(messages()).toContain(`View ModelAudit Scan Results: ${base}/model-audit/remote-scan`);
    if (base === app) {
      expect(messages()).not.toContain('canary');
    }
    expect(process.exitCode).toBe(0);
  });

  it('uses the destination in the current YAML when the stored eval has none', async () => {
    vi.stubEnv('PROMPTFOO_REMOTE_API_BASE_URL', undefined);
    writeFileSync(
      join(directory, 'promptfooconfig.yaml'),
      `sharing:
  apiBaseUrl: https://new-api.example
  appBaseUrl: https://new-app.example
`,
    );
    await saveEval('eval-local', 1000);
    await share();
    await expectEvalUpload('eval-local', 'https://new-api.example/api/eval');
    expect(messages()).toContain('https://new-app.example/eval/remote-eval');
  });

  it('reports an empty database', async () => {
    await share();
    expect(messages('error')).toContain('Could not load results');
    expect(process.exitCode).toBe(1);
    expect(await uploads()).toEqual([]);
  });

  it.each([
    { args: ['eval-missing'], reason: 'Could not find eval with ID eval-missing' },
    { args: ['scan-missing'], reason: 'Could not find model audit with ID scan-missing' },
    { args: [], reason: 'eval-running cannot be shared' },
  ])(
    'refuses to upload for $args when the selection is missing or incomplete',
    async ({ args, reason }) => {
      await saveScan('scan-ok', 1000);
      await saveEval('eval-ok', 2000);
      await saveEval('eval-running', 3000, { complete: false });
      await share(...args);
      expect(messages('error')).toContain(reason);
      expect(process.exitCode).toBe(1);
      expect(await uploads()).toEqual([]);
    },
  );

  it.each(['eval-local', 'scan-local'])(
    'shows the signup destination when %s cannot be shared',
    async (id) => {
      vi.stubEnv('PROMPTFOO_REMOTE_API_BASE_URL', undefined);
      vi.stubEnv('PROMPTFOO_SHARING_APP_BASE_URL', app);
      await saveScan('scan-local', 1000);
      await saveEval('eval-local', 2000, { sharing: true });
      await share(id);
      expect(messages()).toContain('You need to have a cloud account');
      expect(messages()).toContain(app + '/welcome');
      expect(process.exitCode).toBe(1);
      expect(await uploads()).toEqual([]);
    },
  );

  it.each(['eval-local', 'scan-local'])(
    'fails without a link when the upload of %s is rejected',
    async (id) => {
      await saveScan('scan-local', 1000);
      await saveEval('eval-local', 2000);
      send.mockResolvedValue(new Response(null, { status: 403 }));
      await share(id);
      expect(messages('error')).toMatch(new RegExp(`Failed to create shareable URL for .* ${id}`));
      expect(messages()).not.toMatch(/View (results|ModelAudit Scan Results):/);
      expect(process.exitCode).toBe(1);
    },
  );
});

describe('sharing an existing cloud eval', () => {
  beforeEach(async () => {
    await saveEval('eval-shared', 1000);
    useCloud();
    send.mockImplementation(async (req) =>
      req.url === api + '/api/v1/results/eval-shared?teamId=team' && req.method === 'GET'
        ? Response.json({ id: 'eval-shared' })
        : receive(req),
    );
  });

  it.each([200, 404])(
    'confirms an unscoped overwrite only for an existing eval (HTTP %i)',
    async (status) => {
      cloudConfig.setCurrentOrganization('unscoped');
      send.mockResolvedValueOnce(new Response(null, { status }));
      vi.mocked(confirm).mockResolvedValue(true);
      await share();
      const [request] = send.mock.calls[0];
      expect(request.method).toBe('GET');
      expect(request.url).toBe(api + '/api/v1/results/eval-shared');
      if (status === 200) {
        expect(confirm).toHaveBeenCalledOnce();
        const message = vi.mocked(confirm).mock.calls[0][0].message;
        expect(message).toContain(app + '/eval/eval-shared');
        expect(message).not.toContain('canary');
      } else {
        expect(confirm).not.toHaveBeenCalled();
      }
      await expectEvalUpload('eval-shared', api + '/api/v1/results');
    },
  );

  it.each([false, new AbortPromptError(), new ExitPromptError()])(
    'exits successfully without overwriting on %s',
    async (answer) => {
      if (answer === false) {
        vi.mocked(confirm).mockResolvedValue(false);
      } else {
        vi.mocked(confirm).mockRejectedValue(answer);
      }
      await share();
      expect(confirm).toHaveBeenCalledOnce();
      expect(await uploads()).toEqual([]);
      expect(logger.error).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(0);
    },
  );

  it('reports unexpected confirmation failures without uploading', async () => {
    vi.mocked(confirm).mockRejectedValue(new Error('Terminal input failed'));
    await share();
    expect(messages('error')).toContain('Terminal input failed');
    expect(process.exitCode).toBe(1);
    expect(await uploads()).toEqual([]);
  });
});

it('confirms the selected team’s existing audit and reuses the scan ID for a legacy response', async () => {
  await saveScan('scan-local', 1000);
  useCloud();
  const audits = api + '/api/v1/model-audits';
  send.mockImplementation(async (req) => {
    if (
      (req.method === 'GET' && req.url === audits + '/scan-local?teamId=team') ||
      req.url === audits + '/share'
    ) {
      return Response.json({});
    }
    return receive(req);
  });
  vi.mocked(confirm).mockResolvedValue(true);
  await share('scan-local');
  expect(confirm).toHaveBeenCalledOnce();
  expect(await uploads()).toEqual([
    {
      url: audits + '/share',
      body: expect.objectContaining({ scanId: 'scan-local', teamId: 'team' }),
    },
  ]);
  expect(messages()).toContain('View ModelAudit Scan Results: ' + app + '/model-audit/scan-local');
});
