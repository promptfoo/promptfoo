import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import confirm from '@inquirer/confirm';
import { AbortPromptError, ExitPromptError } from '@inquirer/core';
import { Command } from 'commander';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { shareCommand } from '../../src/commands/share';
import { getDb } from '../../src/database';
import { modelAuditsTable } from '../../src/database/tables';
import * as envars from '../../src/envars';
import { cloudConfig } from '../../src/globalConfig/cloud';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import ModelAudit from '../../src/models/modelAudit';
import * as shareBrowser from '../../src/node/shareBrowser';
import { createShareableUrl } from '../../src/share';
import * as defaults from '../../src/util/config/default';
import { createCompletedPrompt, createEvaluateResult } from '../factories/eval';
import { mockHttp } from '../providers/mockHttp';
import { clearEvalTables } from '../util/evalDb';
import { readUpload } from '../util/shareHttp';
import { createTempDir, removeTempDir, stripAnsi } from '../util/utils';
import { mcpSession } from './mcp/session';

vi.mock('@inquirer/confirm');
vi.mock('../../src/logger');
const tool = 'share_evaluation';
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

beforeAll(() => runDbMigrations());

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
  {
    complete = true,
    sharing,
    online,
  }: { complete?: boolean; sharing?: boolean; online?: boolean } = {},
) {
  const prompt = createCompletedPrompt();
  // `promptfoo online watch` marks the evals it records with `metadata.online`.
  const config = { sharing, ...(online && { metadata: { online: true } }) };
  const evaluation = await Eval.create(config, [prompt], {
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
  expect(await uploads()).toMatchObject([
    { url, body: { id } },
    { url: url + '/remote-eval/results', body: [{ response: { output: id } }] },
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
    expect(await uploads()).toMatchObject([
      {
        url: api + '/api/v1/model-audits/share',
        body: { scanId: selected, modelPath: selected + '.pkl' },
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

  it('uploads agent turns graded by the online worker only when asked for by id', async () => {
    await saveEval('eval-mine', 1000);
    await saveScan('scan-older', 2000);
    await saveEval('eval-agent-turns', 3000, { online: true });
    await share();
    expect(messages('error')).toContain('promptfoo share eval-agent-turns');
    expect(messages()).not.toContain('Sharing eval');
    expect(process.exitCode).toBe(1);
    expect(await uploads()).toEqual([]);

    process.exitCode = 0;
    await share('eval-agent-turns');
    await expectEvalUpload('eval-agent-turns', api + '/api/eval');
    expect(process.exitCode).toBe(0);
  });

  it('still shares a model audit that is newer than the online eval', async () => {
    await saveEval('eval-agent-turns', 1000, { online: true });
    await saveScan('scan-new', 2000);
    await share();
    expect(await uploads()).toMatchObject([{ body: { scanId: 'scan-new' } }]);
    expect(process.exitCode).toBe(0);
  });

  it.each([
    { args: ['eval-missing'], reason: 'Could not find eval with ID eval-missing' },
    { args: ['scan-missing'], reason: 'Could not find model audit with ID scan-missing' },
    { args: [], reason: 'eval-running cannot be shared' },
  ])('refuses $args with $reason', async ({ args, reason }) => {
    await saveScan('scan-ok', 1000);
    await saveEval('eval-ok', 2000);
    await saveEval('eval-running', 3000, { complete: false });
    await share(...args);
    expect(messages('error')).toContain(reason);
    expect(process.exitCode).toBe(1);
    expect(await uploads()).toEqual([]);
  });

  it.each(['eval-local', 'scan-local'])('shows signup for disabled %s', async (id) => {
    vi.stubEnv('PROMPTFOO_REMOTE_API_BASE_URL', undefined);
    vi.stubEnv('PROMPTFOO_SHARING_APP_BASE_URL', app);
    await saveScan('scan-local', 1000);
    await saveEval('eval-local', 2000, { sharing: true });
    await share(id);
    expect(messages()).toContain('You need to have a cloud account');
    expect(messages()).toContain(app + '/welcome');
    expect(process.exitCode).toBe(1);
    expect(await uploads()).toEqual([]);
  });

  it.each(['eval-local', 'scan-local'])('rejects %s without a link', async (id) => {
    await saveScan('scan-local', 1000);
    await saveEval('eval-local', 2000);
    send.mockResolvedValue(new Response(null, { status: 403 }));
    await share(id);
    expect(messages('error')).toMatch(new RegExp(`Failed to create shareable URL for .* ${id}`));
    expect(messages()).not.toMatch(/View (results|ModelAudit Scan Results):/);
    expect(process.exitCode).toBe(1);
  });
});

describe('interactive hosted share', () => {
  const host = 'https://promptfoo.openai.com';
  const token = 'sk-promptfoo-cli-synthetic';
  const identity = {
    user: { email: 'user@example.com' },
    organization: { id: 'org', name: 'Example' },
    app: { url: host },
    tokenScope: { type: 'team-scoped', teamId: 'project', teamName: 'Sandbox' },
  };

  beforeEach(async () => {
    vi.stubEnv('PROMPTFOO_REMOTE_API_BASE_URL', undefined);
    vi.stubEnv('PROMPTFOO_SHARING_APP_BASE_URL', undefined);
    vi.stubEnv('PROMPTFOO_API_KEY', undefined);
    vi.spyOn(envars, 'isNonInteractive').mockReturnValue(false);
    vi.spyOn(shareBrowser, 'requestShareLogin').mockResolvedValue(token);
    vi.mocked(confirm).mockResolvedValue(true);
    await saveEval('eval-local', 1000);
    send.mockImplementation(async (req) => {
      if (req.url === host + '/api/v1/users/me') {
        return req.headers.get('authorization') === 'Bearer ' + token
          ? Response.json(identity)
          : new Response(null, { status: 401 });
      }
      return receive(req);
    });
  });

  describe('sharing from another directory', () => {
    const session = mcpSession();
    it.each(['true', `{ apiBaseUrl: "${host}" }`])(
      'refuses to replace a private destination with sharing: %s',
      async (override) => {
        const evaluation = (await Eval.findById('eval-local'))!;
        evaluation.config.sharing = { apiBaseUrl: api, appBaseUrl: app };
        await evaluation.save();
        cloudConfig.saveBrowserLogin(token, identity.user.email, 'org', 'project');
        writeFileSync(join(directory, 'promptfooconfig.yaml'), `sharing: ${override}`);
        await share('eval-local');
        expect(await session.error(tool, { evalId: 'eval-local' })).toContain(
          'configured destination',
        );
        expect(messages('error')).toContain('conflicts with the saved Promptfoo login');
        expect(process.exitCode).toBe(1);
        expect(send).not.toHaveBeenCalled();
      },
    );
  });

  it.each(['headless', 'changed team', 'environment key'])(
    'keeps the project guard active with %s and during background uploads',
    async (mode) => {
      const evaluation = (await Eval.findById('eval-local'))!;
      evaluation.config.metadata = { configId: 'config', teamId: 'private-project' };
      await evaluation.save();
      cloudConfig.saveBrowserLogin(token, identity.user.email, 'org', 'project');
      if (mode === 'changed team') {
        cloudConfig.setCurrentTeamId('private-project', 'org');
      } else if (mode === 'headless') {
        vi.mocked(envars.isNonInteractive).mockReturnValue(true);
      } else {
        vi.stubEnv('PROMPTFOO_API_KEY', 'different-key');
      }
      await share('eval-local');
      expect(process.exitCode).toBe(1);
      expect(await createShareableUrl(evaluation, { silent: true })).toBeNull();
      expect(shareBrowser.requestShareLogin).not.toHaveBeenCalled();
      expect(await uploads()).toEqual([]);
    },
  );

  it.each(['eval-local', 'scan-local'])('keeps manual sign-in by default for %s', async (id) => {
    await saveScan('scan-local', 2000);
    await share(id);
    expect(messages()).toContain('/welcome');
    expect(shareBrowser.requestShareLogin).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('does not open a browser to renew an expired login by default', async () => {
    cloudConfig.saveBrowserLogin('sk-promptfoo-cli-expired', identity.user.email, 'org', 'project');
    await share();
    expect(messages('error')).toContain('login expired');
    expect(shareBrowser.requestShareLogin).not.toHaveBeenCalled();
    expect(await uploads()).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it('requires login for an explicitly configured hosted destination', async () => {
    writeFileSync(
      join(directory, 'promptfooconfig.yaml'),
      `sharing: { apiBaseUrl: "${host}/", appBaseUrl: "${host}" }`,
    );
    vi.mocked(envars.isNonInteractive).mockReturnValue(true);
    await share('--browser-login');
    const evaluation = (await Eval.findById('eval-local'))!;
    evaluation.config.sharing = { apiBaseUrl: host };
    expect(await createShareableUrl(evaluation, { silent: true })).toBeNull();
    expect(send).not.toHaveBeenCalled();
    vi.mocked(envars.isNonInteractive).mockReturnValue(false);
    await share('--browser-login');
    expect(shareBrowser.requestShareLogin).toHaveBeenCalledOnce();
    await expectEvalUpload('eval-local', host + '/api/v1/results');
  });

  it.each(['missing', 'expired'])(
    'authorizes a manual model audit with a %s login',
    async (login) => {
      await saveScan('scan-new', 2000);
      if (login === 'expired') {
        cloudConfig.saveBrowserLogin(
          'sk-promptfoo-cli-expired',
          identity.user.email,
          'org',
          'project',
        );
        await share('scan-new', '--browser-login');
      } else {
        await share('--browser-login'); // The scan is newer than the saved eval.
      }
      expect(shareBrowser.requestShareLogin).toHaveBeenCalledOnce();
      expect(cloudConfig.getSharing()).toBe(false);
      expect(await uploads()).toMatchObject([
        {
          url: host + '/api/v1/model-audits/share',
          body: { scanId: 'scan-new', teamId: 'project' },
        },
      ]);
      expect(messages()).toContain(host + '/model-audit/remote-scan');
    },
  );

  it.each(['headless', 'private destination'])(
    'never launches audit sign-in with %s',
    async (mode) => {
      await saveScan('scan-new', 2000);
      if (mode === 'headless') {
        vi.mocked(envars.isNonInteractive).mockReturnValue(true);
      } else {
        writeFileSync(join(directory, 'promptfooconfig.yaml'), `sharing: { apiBaseUrl: "${api}" }`);
      }
      await share('--browser-login');
      expect(process.exitCode).toBe(1);
      expect(shareBrowser.requestShareLogin).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    },
  );

  it('validates, saves and uses the approved project on the original share and a subsequent run', async () => {
    await share('--browser-login');
    expect(send.mock.calls[0][0].url).toBe(host + '/api/v1/users/me');
    expect(send.mock.calls[0][0].redirect).toBe('error');
    expect(cloudConfig.getCurrentTeamId('org')).toBe('project');
    expect(cloudConfig.getSharing()).toBe(false);
    expect(confirm).toHaveBeenCalledWith({
      message: expect.stringContaining('user@example.com / Example / Sandbox (project ID project)'),
      default: false,
    });
    expect(cloudConfig.getApiHost()).toBe(host);
    await expectEvalUpload('eval-local', host + '/api/v1/results');
    expect((await uploads())[0].body).toMatchObject({
      config: { metadata: { teamId: 'project' } },
    });
    expect(
      send.mock.calls.every(([req]) => req.headers.get('authorization') === 'Bearer ' + token),
    ).toBe(true);
    expect(
      send.mock.calls.filter(([req]) => req.method === 'POST').map(([req]) => req.redirect),
    ).toEqual(['error', 'error']);
    expect(messages()).not.toContain(token);
    await share('eval-local');
    expect(confirm).toHaveBeenCalledOnce();
    expect(shareBrowser.requestShareLogin).toHaveBeenCalledOnce();
    expect(await uploads()).toHaveLength(4);
  });

  it('does not save or upload to a valid but unconfirmed project', async () => {
    vi.mocked(confirm).mockResolvedValue(false);
    await share('--browser-login');
    expect(cloudConfig.isEnabled()).toBe(false);
    expect(await uploads()).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it('refuses a conflicting destination for both explicit and background shares', async () => {
    cloudConfig.saveBrowserLogin(token, identity.user.email, 'org', 'project');
    vi.stubEnv('PROMPTFOO_REMOTE_API_BASE_URL', api);
    await share();
    expect(messages('error')).toContain('conflicts with the saved Promptfoo login');
    const evaluation = await Eval.findById('eval-local');
    await expect(createShareableUrl(evaluation!, { silent: true })).resolves.toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it('respects a custom destination from the saved eval environment', async () => {
    const evaluation = await Eval.findById('eval-local');
    evaluation!.config.env = { PROMPTFOO_REMOTE_API_BASE_URL: api };
    vi.spyOn(Eval, 'findById').mockResolvedValue(evaluation);
    await share('eval-local', '--browser-login');
    expect(shareBrowser.requestShareLogin).not.toHaveBeenCalled();
    cloudConfig.saveBrowserLogin(token, identity.user.email, 'org', 'project');
    await share('eval-local');
    expect(messages('error')).toContain('conflicts with the saved Promptfoo login');
    expect(send).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps sharing=%s when renewing the same login', async (sharing) => {
    cloudConfig.saveBrowserLogin('sk-promptfoo-cli-expired', identity.user.email, 'org', 'project');
    cloudConfig.setSharing(sharing);
    await share('--browser-login');
    expect(confirm).not.toHaveBeenCalled();
    expect(shareBrowser.requestShareLogin).toHaveBeenCalledOnce();
    expect(cloudConfig.getApiKey()).toBe(token);
    expect(cloudConfig.getSharing()).toBe(sharing);
    await expectEvalUpload('eval-local', host + '/api/v1/results');
  });

  it('preserves a different login saved while confirmation was pending', async () => {
    vi.mocked(confirm).mockImplementationOnce(async () => {
      cloudConfig.saveBrowserLogin('sk-promptfoo-cli-newer', identity.user.email, 'org', 'other');
      return true;
    });
    await share('--browser-login');
    expect(cloudConfig.getApiKey()).toBe('sk-promptfoo-cli-newer');
    expect(messages('error')).toContain('login changed');
    expect(await uploads()).toEqual([]);
  });

  it('refuses to switch a saved project during renewal', async () => {
    cloudConfig.saveBrowserLogin(
      'sk-promptfoo-cli-expired',
      identity.user.email,
      'org',
      'other-project',
    );
    await share('--browser-login');
    expect(messages('error')).toContain('differs from the selected project');
    expect(cloudConfig.getApiKey()).toBe('sk-promptfoo-cli-expired');
    expect(await uploads()).toEqual([]);
  });

  it.each([403, 503])('does not treat HTTP %i as expiry', async (status) => {
    cloudConfig.saveBrowserLogin(token, identity.user.email, 'org', 'project');
    send.mockResolvedValueOnce(new Response(null, { status }));
    await share('--browser-login');
    expect(shareBrowser.requestShareLogin).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(await uploads()).toEqual([]);
  });

  it.each([
    ['unscoped', JSON.stringify({ ...identity, tokenScope: { type: 'org-wide' } })],
    ['malformed', token],
  ])('rejects %s identity responses without exposing them', async (_, body) => {
    send.mockResolvedValueOnce(new Response(body));
    await share('--browser-login');
    expect(messages('error')).toContain('Could not verify the project');
    expect(messages('error')).not.toContain(token);
    expect(cloudConfig.isEnabled()).toBe(false);
    expect(await uploads()).toEqual([]);
  });

  it('refuses an eval bound to a different project before saving or uploading', async () => {
    const evaluation = await Eval.findById('eval-local');
    evaluation!.config.metadata = { configId: 'config', teamId: 'another-project' };
    vi.spyOn(Eval, 'findById').mockResolvedValue(evaluation);
    await share('eval-local', '--browser-login');
    expect(messages('error')).toContain('differs from the selected project');
    expect(cloudConfig.isEnabled()).toBe(false);
    expect(await uploads()).toEqual([]);
  });

  it('verifies the project for equivalent hosted URLs in headless environments', async () => {
    const evaluation = (await Eval.findById('eval-local'))!;
    evaluation.config.metadata = { configId: 'config', teamId: 'other' };
    vi.stubEnv('PROMPTFOO_CLOUD_API_URL', 'https://PROMPTFOO.openai.com:443/');
    vi.stubEnv('PROMPTFOO_API_KEY', token);
    vi.mocked(envars.isNonInteractive).mockReturnValue(true);
    expect(await createShareableUrl(evaluation, { silent: true })).toBeNull();
    expect(messages('error')).toContain('differs from the selected project');
    expect(await uploads()).toEqual([]);
  });

  it('does not upload an explicitly hosted eval to a different saved cloud', async () => {
    useCloud();
    const evaluation = (await Eval.findById('eval-local'))!;
    evaluation.config.sharing = { apiBaseUrl: host };
    expect(await createShareableUrl(evaluation, { silent: true })).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects an environment credential changed while verifying the project', async () => {
    vi.stubEnv('PROMPTFOO_CLOUD_API_URL', host);
    vi.stubEnv('PROMPTFOO_API_KEY', token);
    send.mockImplementationOnce(async () => {
      vi.stubEnv('PROMPTFOO_API_KEY', 'sk-promptfoo-cli-other');
      return Response.json(identity);
    });
    await share();
    expect(messages('error')).toContain('login changed');
    expect(await uploads()).toEqual([]);
  });

  it('honors an explicit environment key without prompting or persisting it', async () => {
    const evaluation = (await Eval.findById('eval-local'))!;
    evaluation.config.metadata = { configId: 'config', teamId: 'project' };
    await evaluation.save();
    vi.stubEnv('PROMPTFOO_CLOUD_API_URL', host);
    vi.stubEnv('PROMPTFOO_API_KEY', token);
    await share('--browser-login');
    expect(shareBrowser.requestShareLogin).not.toHaveBeenCalled();
    await expectEvalUpload('eval-local', host + '/api/v1/results');
    expect(messages()).toContain(host + '/eval/remote-eval');
    vi.stubEnv('PROMPTFOO_API_KEY', undefined);
    expect(cloudConfig.isEnabled()).toBe(false);
  });

  it('stops after cancellation without changing the login or uploading', async () => {
    vi.mocked(shareBrowser.requestShareLogin).mockRejectedValue(new Error('Sign-in cancelled.'));
    await share('--browser-login');
    expect(process.exitCode).toBe(1);
    expect(cloudConfig.isEnabled()).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('leaves headless, disabled and custom destination shares alone', async () => {
    vi.mocked(envars.isNonInteractive).mockReturnValue(true);
    await share('--browser-login');
    vi.mocked(envars.isNonInteractive).mockReturnValue(false);
    vi.stubEnv('PROMPTFOO_DISABLE_SHARING', 'true');
    await share('--browser-login');
    expect(send).not.toHaveBeenCalled();
    vi.stubEnv('PROMPTFOO_DISABLE_SHARING', undefined);
    vi.stubEnv('PROMPTFOO_REMOTE_API_BASE_URL', api);
    await share('--browser-login');
    await expectEvalUpload('eval-local', api + '/api/eval');
    expect(shareBrowser.requestShareLogin).not.toHaveBeenCalled();
  });
});

describe('sharing saved evaluations over MCP', () => {
  const session = mcpSession();
  const evalId = 'eval-local';

  it('refuses missing, unfinished and disabled shares before sending any requests', async () => {
    expect(await session.error(tool)).toContain('No evaluations found');
    await saveEval('eval-running', 1000, { complete: false });
    await saveEval(evalId, 2000);
    expect(await session.error(tool, { evalId: 'missing' })).toContain('ID: missing');
    expect(await session.error(tool, { evalId: 'eval-running' })).toContain('cannot be shared');
    vi.stubEnv('PROMPTFOO_REMOTE_API_BASE_URL', undefined);
    expect(await session.error(tool)).toContain('Sharing is not enabled');
    expect(send).not.toHaveBeenCalled();

    writeFileSync(
      join(directory, 'promptfooconfig.yaml'),
      `sharing: { apiBaseUrl: "${api}", appBaseUrl: "${withCredentials}" }`,
    );
    vi.stubEnv('PROMPTFOO_DISABLE_SHARING', 'true');
    expect(await session.error(tool)).toContain('Failed to create shareable URL');
    expect(send).not.toHaveBeenCalled();
    vi.stubEnv('PROMPTFOO_DISABLE_SHARING', undefined);
    const shared = await session.call(tool);
    expect(JSON.stringify(shared)).not.toContain('canary');
    expect(shared).toMatchObject({ evalId, shareUrl: app + '/eval/remote-eval' });
    await expectEvalUpload(evalId, api + '/api/eval');
  });

  it('uploads agent turns graded by the online worker only when asked for by id', async () => {
    await saveEval(evalId, 1000);
    await saveEval('eval-agent-turns', 2000, { online: true });
    expect(await session.error(tool)).toContain('eval-agent-turns, holds agent turns');
    expect(send).not.toHaveBeenCalled();
    const shared = await session.call(tool, { evalId: 'eval-agent-turns' });
    expect(shared).toMatchObject({ evalId: 'eval-agent-turns' });
    await expectEvalUpload('eval-agent-turns', api + '/api/eval');
  });
});

describe('sharing an existing cloud eval', () => {
  beforeEach(async () => {
    vi.spyOn(envars, 'isNonInteractive').mockReturnValue(false);
    await saveEval('eval-shared', 1000);
    useCloud();
    send.mockImplementation(async (req) =>
      req.url === api + '/api/v1/results/eval-shared?teamId=team' && req.method === 'GET'
        ? Response.json({ id: 'eval-shared' })
        : receive(req),
    );
  });

  describe('MCP', () => {
    const session = mcpSession();
    it('reuses a team share without credentials or writes unless explicitly asked to overwrite', async () => {
      const evalId = 'eval-shared';
      const existing = await session.call(tool);
      expect(existing).toMatchObject({ evalId, url: app + '/eval/' + evalId, isExisting: true });
      expect(JSON.stringify(existing)).not.toContain('canary');
      expect(existing.shareUrl).toBe(existing.url);
      const unmasked = await session.call(tool, { evalId, showAuth: true });
      expect(unmasked.url).toBe(withCredentials + '/eval/' + evalId);
      expect(unmasked.shareUrl).toBe(unmasked.url);
      expect(await uploads()).toEqual([]);
      const updated = await session.call(tool, { evalId, overwrite: true, showAuth: true });
      expect(updated.shareUrl).toBe(withCredentials + '/eval/remote-eval');
      await expectEvalUpload(evalId, api + '/api/v1/results');
    });
  });

  it.each(['eval-shared', 'scan-local'])('does not overwrite %s on a failed lookup', async (id) => {
    await saveScan('scan-local', 1000);
    send.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await share(id);
    expect(process.exitCode).toBe(1);
    expect(messages('error')).toContain('existing share (HTTP 503)');
    expect(await uploads()).toEqual([]);
  });

  it('returns an existing link without prompting or overwriting in a headless terminal', async () => {
    vi.mocked(envars.isNonInteractive).mockReturnValue(true);
    await share();
    expect(confirm).not.toHaveBeenCalled();
    expect(messages()).toContain(app + '/eval/eval-shared');
    expect(await uploads()).toEqual([]);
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
  vi.spyOn(envars, 'isNonInteractive').mockReturnValue(false);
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
  expect(await uploads()).toMatchObject([
    { url: audits + '/share', body: { scanId: 'scan-local', teamId: 'team' } },
  ]);
  expect(messages()).toContain('View ModelAudit Scan Results: ' + app + '/model-audit/scan-local');
});
