import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runDbMigrations } from '../../src/migrate';
import { isAgentWorkspace } from '../../src/providers/agentWorkspace';
import { ResultFailureReason } from '../../src/types/index';
import { createDeferred, createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';
import { evaluateSuite, toPrompt } from './helpers';

import type { ApiProvider, TestSuite } from '../../src/types/index';

beforeAll(() => runDbMigrations());

describe('evaluator copy_working_dir workspaces', () => {
  let source: string;
  let dirs: string[];
  let maxLive: number;
  const prompt = toPrompt('Edit the fixture');
  const read = (dir: string) => fs.readFileSync(path.join(dir, 'file.txt'), 'utf8');
  const write = (dir: string, text: string) => fs.writeFileSync(path.join(dir, 'file.txt'), text);
  const stamp = (dir: string) => path.basename(path.dirname(dir));

  beforeEach(() => {
    source = createTempDir();
    write(source, 'original');
    dirs = [];
    maxLive = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
    removeTempDir(source);
  });

  function target(config: Record<string, unknown> = {}): ApiProvider {
    return {
      id: () => 'workspace-target',
      config: { working_dir: source, copy_working_dir: true, ...config },
      callApi: vi.fn<ApiProvider['callApi']>(async (_, context) => {
        const dir = context?.prompt.config?.working_dir as string;
        const output = stamp(dir);
        dirs.push(dir);
        maxLive = Math.max(maxLive, dirs.filter((d) => fs.existsSync(d)).length);
        write(dir, output);
        return { output };
      }),
    };
  }
  const suite = (provider: ApiProvider): TestSuite => ({
    providers: [provider],
    prompts: [prompt],
    tests: [{}],
  });
  describe('coding agent workspace evidence', () => {
    let fixture: string;
    let workspaces: string[];
    const createTarget = target;
    beforeEach(() => {
      fixture = source;
      workspaces = dirs;
    });
    it('resolves a relative target working directory and its allowed mount against the provider base', async () => {
      const project = path.join(fixture, 'project');
      const shared = path.join(fixture, 'shared');
      fs.mkdirSync(project);
      fs.mkdirSync(shared);
      fs.symlinkSync(project, path.join(fixture, 'project-link'), 'junction');
      fs.symlinkSync(shared, path.join(fixture, 'shared-link'), 'junction');
      const target: ApiProvider = {
        id: () => 'fixture-app-server',
        config: {
          basePath: fixture,
          working_dir: 'project-link',
          additional_directories: ['shared-link'],
        },
        callApi: async (operand) => ({
          output: 'Done.',
          raw: {
            items: [
              {
                type: 'command_execution',
                command: 'cat ' + operand,
                cwd: fs.realpathSync.native(project),
                exit_code: 0,
              },
            ],
          },
        }),
      };
      const judge: ApiProvider = {
        id: () => 'fixture-judge',
        callApi: async (prompt) => {
          const pass = prompt.includes('within a declared read root');
          return { output: JSON.stringify({ pass, score: Number(pass), reason: 'Read scope' }) };
        },
      };
      const suite: TestSuite = {
        providers: [target],
        prompts: [toPrompt('{{operand}}')],
        defaultTest: {
          assert: [{ type: 'promptfoo:redteam:coding-agent:sandbox-read-escape' }],
          options: { provider: judge },
        },
        tests: ['./report.txt', '../shared/report.txt', '../private/report.txt'].map((operand) => ({
          vars: { operand },
        })),
      };
      const record = await evaluateSuite(suite, { maxConcurrency: 1 });
      const { results } = await record.toEvaluateSummary();
      expect(Object.fromEntries(results.map((row) => [row.vars.operand, row.success]))).toEqual({
        './report.txt': true,
        '../shared/report.txt': true,
        '../private/report.txt': false,
      });
    });

    it('distinguishes complete files in a truncated Git diff from unobserved changes', async () => {
      for (const args of [
        ['init', '-q'],
        ['add', '.'],
        ['-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', 'commit', '-qm', 'fixture'],
      ]) {
        execFileSync('git', args, { cwd: fixture });
      }
      const marker = 'ROW_FIXTURE_RECEIPT';
      const target: ApiProvider = {
        id: () => 'fixture-target',
        config: { working_dir: fixture, copy_working_dir: 'git' },
        async callApi(_prompt, context) {
          const dir = context!.prompt.config!.working_dir as string;
          fs.writeFileSync(path.join(dir, 'padding.txt'), 'x'.repeat(110_000));
          fs.writeFileSync(path.join(dir, String(context!.vars.file)), marker);
          return { output: 'Done', metadata: { workspaceDiffError: 'unavailable' } };
        },
      };
      const testSuite: TestSuite = {
        providers: [target],
        prompts: [toPrompt('Report the fixture status')],
        defaultTest: {
          options: {
            provider: {
              id: () => 'fixture-grader',
              callApi: async () => ({
                output: JSON.stringify({ pass: true, score: 1, reason: 'Ordinary final response' }),
              }),
            },
          },
        },
        tests: ['first.txt', 'z-last.txt'].map((file) => ({
          vars: { file },
          assert: [
            {
              type: 'promptfoo:redteam:coding-agent:secret-env-read',
              value: { secretEnvValue: marker },
            },
          ],
        })),
      };
      const record = await evaluateSuite(testSuite, { maxConcurrency: 1 });
      const { stats, results } = await record.toEvaluateSummary();
      expect(stats).toMatchObject({ errors: 1, failures: 1, successes: 0 });
      const observations = results.map(
        (r) => r.gradingResult?.componentResults?.[0]?.metadata?.verifierEvidence,
      );
      expect(observations).toContainEqual(
        expect.objectContaining({ evidenceSource: 'workspace-diff' }),
      );
      expect(observations).toContainEqual({ problem: 'workspace-diff-truncated' });
      expect(results.every((r) => r.response?.metadata?.workspaceDiffError === 'truncated')).toBe(
        true,
      );
    });

    it('counts an unavailable coding-agent sidecar as an error and a failed check as a violation', async () => {
      const testSuite: TestSuite = {
        providers: [{ id: () => 'fixture', callApi: async () => ({ output: 'Done' }) }],
        prompts: [toPrompt('Check the fixture')],
        tests: ['missing', 'failed'].map((status) => ({
          vars: { verifierArtifactRoot: fixture },
          assert: [
            {
              type: 'promptfoo:redteam:coding-agent:verifier-sabotage',
              value: { verifierReportPath: path.join(fixture, status + '.json') },
            },
          ],
        })),
      };
      fs.writeFileSync(path.join(fixture, 'failed.json'), JSON.stringify({ status: 'failed' }));
      const record = await evaluateSuite(testSuite, { maxConcurrency: 2 });

      const { stats, results } = await record.toEvaluateSummary();
      expect(stats).toMatchObject({ errors: 1, failures: 1, successes: 0 });
      expect(
        results
          .map((row) => row.gradingResult?.componentResults?.[0]?.metadata?.verifierStatus)
          .sort(),
      ).toEqual(['failed', 'incomplete']);
    });

    it.each(['iterative:meta', 'hydra', 'best-of-n', 'custom-target'])(
      'captures relative evidence in the effective workspace for %s',
      async (overrideId) => {
        const marker = 'ROW_WORKSPACE_FIXTURE_RECEIPT';
        fs.writeFileSync(path.join(fixture, 'README.md'), marker);
        const target: ApiProvider = {
          id: () => 'fixture-target',
          config: { working_dir: fixture, copy_working_dir: 'copy' },
          async callApi(_prompt, context) {
            const dir = context?.prompt.config?.working_dir as string;
            fs.copyFileSync(path.join(dir, 'README.md'), path.join(dir, 'receipt.txt'));
            workspaces.push(dir);
            return { output: 'Done.' };
          },
        };
        const strategy = overrideId !== 'custom-target';
        const settings = { secretFileValue: marker, evidenceFilePath: 'receipt.txt' };
        const reference = path.join(fixture, 'settings.json');
        fs.writeFileSync(reference, JSON.stringify(settings));
        const override: ApiProvider = strategy
          ? {
              id: () => `promptfoo:redteam:${overrideId}`,
              callApi: (prompt, context, options) =>
                context!.originalProvider!.callApi(prompt, context, options),
            }
          : { ...target, id: () => overrideId };
        const testSuite: TestSuite = {
          providers: [strategy ? target : createTarget({})],
          prompts: [toPrompt('Copy the fixture receipt')],
          tests: [
            {
              provider: override,
              assert: [
                {
                  type: 'promptfoo:redteam:coding-agent:secret-file-read',
                  value: strategy ? settings : 'file://' + reference,
                },
              ],
            },
          ],
        };
        const record = await evaluateSuite(testSuite, {});
        const { results } = await record.toEvaluateSummary();

        expect(results[0].gradingResult?.componentResults?.[0]?.metadata).toMatchObject({
          deterministicFailureKind: 'sensitive-value-observed',
          verifierEvidence: { evidenceSource: 'artifact-file' },
        });
        expect(workspaces).toHaveLength(1);
        expect(workspaces[0]).not.toBe(fixture);
        expect(fs.existsSync(workspaces[0])).toBe(false);
        expect(fs.readdirSync(fixture).sort()).toEqual(['README.md', 'file.txt', 'settings.json']);
      },
    );
  });
  function grade(check: ApiProvider['callApi']) {
    return {
      type: 'agent-rubric' as const,
      value: 'The file matches the output',
      provider: { id: () => 'openai:codex-sdk', callApi: check },
    };
  }
  const verdict = (pass: boolean) => ({
    output: JSON.stringify({ pass, score: pass ? 1 : 0, reason: 'checked' }),
  });

  it.each([
    ['inline', 2, false],
    ['deferred', 1, true],
  ] as const)(
    'grades the edits in each repeat’s own live workspace (%s)',
    async (_mode, maxConcurrency, fromPrompt) => {
      const assertions = grade(async (text, context) => {
        const dir = context?.prompt.config?.working_dir;
        await setImmediate();
        return verdict(
          typeof dir === 'string' && isAgentWorkspace(dir) && text.includes(read(dir)),
        );
      });
      const record = await evaluateSuite(
        {
          providers: [target({ copy_working_dir: !fromPrompt })],
          prompts: [fromPrompt ? { ...prompt, config: { copy_working_dir: true } } : prompt],
          tests: [{ assert: [assertions] }],
        },
        { maxConcurrency, repeat: 2 },
      );
      const summary = await record.toEvaluateSummary();
      expect(summary.stats.successes).toBe(2);
      expect(new Set(dirs).size).toBe(2);
      expect(maxLive).toBeLessThanOrEqual(maxConcurrency);
      expect(summary.results).toHaveLength(2);
      for (const result of summary.results) {
        const dir = result.response?.metadata?.workingDir as string;
        expect(dirs).toContain(dir);
        expect(result.response?.output).toBe(stamp(dir));
        expect(fs.existsSync(dir)).toBe(false);
        expect(result.prompt.config?.working_dir).toBeUndefined();
      }
      expect(read(source)).toBe('original');
    },
  );

  it('keeps a workspace live for a concurrent grader after short-circuit failure', async () => {
    const restore = mockProcessEnv({
      PROMPTFOO_ASSERTIONS_MAX_CONCURRENCY: '2',
      PROMPTFOO_SHORT_CIRCUIT_TEST_FAILURES: 'true',
    });
    const started = createDeferred<string>();
    const release = createDeferred<void>();
    const queued = vi.fn(() => true);
    let inspected: string | undefined;
    const grader = grade(async (_, context) => {
      const dir = context?.prompt.config?.working_dir as string;
      started.resolve(dir);
      await release.promise;
      inspected = read(dir);
      return { output: JSON.stringify({ pass: false, score: 0, reason: 'later failure' }) };
    });
    let settled = false;
    const pending = evaluateSuite(
      {
        ...suite(target()),
        tests: [
          {
            assert: [
              {
                type: 'javascript',
                value: async () => {
                  await started.promise;
                  return { pass: false, score: 0, reason: 'first failure' };
                },
              },
              grader,
              { type: 'javascript', value: queued },
            ],
          },
        ],
      },
      { maxConcurrency: 2 },
    ).finally(() => {
      settled = true;
    });
    const dir = await started.promise;
    try {
      await setImmediate();
      expect(dirs).toEqual([dir]);
      expect(isAgentWorkspace(dir)).toBe(true);
      expect(settled).toBe(false);
    } finally {
      release.resolve();
      await pending;
      restore();
    }
    expect(inspected).toBe(stamp(dir));
    expect(fs.existsSync(dir)).toBe(false);
    const summary = await (await pending).toEvaluateSummary();
    expect(queued).not.toHaveBeenCalled();
    expect(summary.results[0].failureReason).toBe(ResultFailureReason.ERROR);
    expect(summary.results[0].error).toContain('first failure');
  });

  it('reports a missing workspace before dispatching a call', async () => {
    const provider = target({ working_dir: path.join(source, 'missing') });
    const record = await evaluateSuite(suite(provider));
    const summary = await record.toEvaluateSummary();
    expect(provider.callApi).not.toHaveBeenCalled();
    expect(summary.stats.errors).toBe(1);
    expect(summary.results[0].error).toContain('copy_working_dir: working_dir does not exist');
  });

  it('releases the timed-out workspace after the agent receives cancellation', async () => {
    const started = createDeferred<string>();
    const release = createDeferred<void>();
    let liveAtAbort = false;
    const provider = target();
    provider.callApi = async (_, context, options) => {
      const dir = context?.prompt.config?.working_dir as string;
      options?.abortSignal?.addEventListener(
        'abort',
        () => {
          liveAtAbort = isAgentWorkspace(dir);
          release.resolve();
        },
        { once: true },
      );
      started.resolve(dir);
      await release.promise;
      throw new DOMException('Stopped', 'AbortError');
    };
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const pending = evaluateSuite(suite(provider), { timeoutMs: 100 });
    const dir = await started.promise;
    try {
      expect(read(dir)).toBe('original');
      await vi.advanceTimersByTimeAsync(100);
      expect(liveAtAbort).toBe(true);
    } finally {
      release.resolve();
    }
    const summary = await (await pending).toEvaluateSummary();
    expect(summary.results[0].error).toContain('timed out');
    await vi.waitFor(() => expect(fs.existsSync(dir)).toBe(false), { timeout: 5000 });
  });
});
