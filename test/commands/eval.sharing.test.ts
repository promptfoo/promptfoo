import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { evalCommand } from '../../src/commands/eval';
import { cloudConfig } from '../../src/globalConfig/cloud';
import logger from '../../src/logger';
import Eval from '../../src/models/eval';
import { doEval } from '../../src/node/doEval';
import * as share from '../../src/share';
import * as cloud from '../../src/util/cloud';
import { mockProcessEnv, stripAnsi } from '../util/utils';

vi.mock('../../src/telemetry');

const config = { providers: ['echo'], prompts: ['hello'], tests: [{ vars: {} }] };
const remote = { apiBaseUrl: 'https://reports.example' };
const url = 'https://reports.example/123';
const configFile = 'test/smoke/fixtures/configs/basic.yaml';

describe('sharing after eval', () => {
  beforeEach(() => {
    vi.spyOn(logger, 'info');
    vi.spyOn(cloud, 'checkCloudPermissions').mockResolvedValue(undefined);
    vi.spyOn(cloud, 'resolveCloudTeam').mockResolvedValue(undefined);
    vi.spyOn(cloud, 'getOrgContext').mockResolvedValue(null);
    vi.spyOn(share, 'createShareableUrl').mockResolvedValue(url);
  });

  afterEach(() => vi.restoreAllMocks());

  function output() {
    return stripAnsi(vi.mocked(logger.info).mock.calls.join('\n'));
  }

  async function savedEval(flags: string[], configShare?: boolean) {
    const command = evalCommand(
      new Command(),
      { ...config, sharing: configShare ?? false, commandLineOptions: { share: configShare } },
      undefined,
    );
    await command.parseAsync([...flags, '--no-table'], { from: 'user' });
    const evaluation = await Eval.latest();
    expect(evaluation?.getStats().successes).toBe(1);
    return evaluation!;
  }

  const localInstructions = /View results:|Feedback:|Share with your team:|Create shareable URL:/;

  it('honors --share over the config and prints the URL after the results', async () => {
    onTestFinished(mockProcessEnv({ PROMPTFOO_API_KEY: 'test-key', CI: 'true' }));
    const evaluation = await savedEval(['--share'], false);
    expect(share.createShareableUrl).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: evaluation.id }),
      { silent: true },
    );
    const text = output();
    expect(text).toContain('✓ Eval complete');
    expect(text).toContain('1 passed (100%)');
    expect(text.indexOf(url)).toBeGreaterThan(text.indexOf('1 passed (100%)'));
    expect(text).not.toContain(`(ID: ${evaluation.id})`);
    expect(text).not.toMatch(localInstructions);
  });

  const shareCommand = 'Create shareable URL: promptfoo share';
  const signup = 'Share with your team: https://promptfoo.app';
  it.each([
    { flags: ['--no-share'], configShare: true, signedIn: true, suggestions: [] },
    { flags: ['--no-share'], configShare: true, signedIn: false, suggestions: [] },
    { flags: [], signedIn: true, suggestions: [shareCommand] },
    { flags: [], signedIn: false, suggestions: [signup] },
  ])(
    'suggests next steps for saved results with flags=$flags signedIn=$signedIn',
    async ({ flags, configShare, signedIn, suggestions }) => {
      onTestFinished(mockProcessEnv({ PROMPTFOO_API_KEY: signedIn ? 'test-key' : undefined }));
      const evaluation = await savedEval(flags, configShare);
      expect(share.createShareableUrl).not.toHaveBeenCalled();
      const text = output();
      expect(text).toContain(`✓ Eval complete (ID: ${evaluation.id})`);
      expect(text).toContain('View results: promptfoo view');
      expect(text).toContain('Feedback: https://promptfoo.dev/feedback');
      expect([shareCommand, signup].filter((message) => text.includes(message))).toEqual(
        suggestions,
      );
    },
  );

  it.each([
    { options: { noShare: true }, configShare: true, sharing: true, signedIn: true, upload: false },
    { configShare: true, sharing: false, apiUrl: remote.apiBaseUrl, upload: true },
    { configShare: false, sharing: true, signedIn: true, upload: false },
    { sharing: true, apiUrl: remote.apiBaseUrl, upload: true },
    { sharing: remote, upload: true },
    { sharing: false, signedIn: true, upload: false },
    { options: { config: [configFile] }, signedIn: true, upload: true },
    { apiUrl: remote.apiBaseUrl, upload: false },
    { options: { share: true }, upload: false },
  ])(
    'applies sharing precedence for %j',
    async ({ options, configShare, sharing, signedIn, apiUrl, upload }) => {
      onTestFinished(
        mockProcessEnv({
          PROMPTFOO_API_KEY: signedIn ? 'test-key' : undefined,
          PROMPTFOO_REMOTE_API_BASE_URL: apiUrl,
        }),
      );
      const team =
        signedIn && upload
          ? {
              id: 'selected-team',
              autoShareDiscovery: {
                initial: cloudConfig.getAutoShareSessionId()!,
                selected: 'selected',
              },
            }
          : undefined;
      vi.mocked(cloud.resolveCloudTeam).mockResolvedValue(team);
      const evaluation = await doEval(
        { ...options, write: false, table: false },
        { ...config, sharing, commandLineOptions: { share: configShare } },
        undefined,
        {},
      );

      expect(evaluation.getStats().successes).toBe(1);
      const text = output();
      expect(text).toContain('✓ Eval complete');
      expect(text).not.toContain(`(ID: ${evaluation.id})`);
      expect(text).not.toMatch(localInstructions);
      if (upload) {
        expect(share.createShareableUrl).toHaveBeenCalledExactlyOnceWith(evaluation, {
          silent: true,
          ...(team && { cloudTeam: team, expectedSessionId: 'selected' }),
        });
      } else {
        expect(share.createShareableUrl).not.toHaveBeenCalled();
      }
    },
  );
});
