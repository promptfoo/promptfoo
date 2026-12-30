import fs from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runDbMigrations } from '../../src/migrate';
import { isAgentWorkspace } from '../../src/providers/agentWorkspace';
import { ResultFailureReason } from '../../src/types/index';
import { getProviderTokenUsage } from '../../src/util/tokenUsage';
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
        return { output, tokenUsage: { total: 7, prompt: 4, completion: 3 } };
      }),
    };
  }
  const suite = (provider: ApiProvider): TestSuite => ({
    providers: [provider],
    prompts: [prompt],
    tests: [{}],
  });
  function grade(check: ApiProvider['callApi']) {
    return {
      type: 'agent-rubric' as const,
      value: 'The file matches the output',
      provider: { id: () => 'openai:codex-sdk', callApi: check },
    };
  }
  const verdict = (pass: boolean) => ({
    tokenUsage: { total: 3, prompt: 2, completion: 1 },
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
      expect(summary.stats.tokenUsage.assertions).toMatchObject({ total: 6, numRequests: 2 });
      expect([...getProviderTokenUsage(record).values()]).toEqual([
        expect.objectContaining({ total: 14, prompt: 8, completion: 6, numRequests: 2 }),
      ]);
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
