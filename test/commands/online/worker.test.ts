import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as timers from 'node:timers/promises';

import { DrizzleQueryError } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureEvent } from '../../../src/commands/online/capture';
import { gradeTurns } from '../../../src/commands/online/evaluate';
import { enqueue, turnKey } from '../../../src/commands/online/store';
import { runOnlineWorker } from '../../../src/commands/online/worker';
import logger from '../../../src/logger';
import { runDbMigrations } from '../../../src/migrate';
import Eval from '../../../src/models/eval';
import { ResultFailureReason } from '../../../src/types/index';
import { clearEvalTables } from '../../util/evalDb';

import type { EvaluateResult } from '../../../src/types/index';

// The evaluator, its matchers and the database are real. `gradeTurns` is only replaced
// in the test that needs to interrupt a batch.
vi.mock('../../../src/commands/online/evaluate', { spy: true });
vi.mock('../../../src/logger');
vi.mock('node:fs/promises', { spy: true });
vi.mock('node:timers/promises', { spy: true });

let root: string;
let directory: string;
const folder = (name: string) => fs.readdir(path.join(directory, name));
const logged = (level: 'info' | 'error') => vi.mocked(logger[level]).mock.calls.flat().join('\n');
const options = (config = 'contains.json') => ({
  directory,
  configPath: path.join(root, config),
  once: true,
  retryErrors: false,
  interval: 100,
});
/** Queue a turn and return the event id the worker gives it. */
async function queue(turnId: string, output = 'reply', second = 0) {
  const capturedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
  const ids = { agent: 'generic', sessionId: 's', turnId } as const;
  await enqueue(directory, { ...ids, input: `task ${turnId}`, output, capturedAt, version: 1 });
  return turnKey(ids);
}
/** Put a turn where an earlier run left it. */
async function leave(name: 'processing' | 'failed', turnId: string, output: string) {
  const file = `${await queue(turnId, output)}.json`;
  await fs.mkdir(path.join(directory, name), { recursive: true, mode: 0o700 });
  await fs.rename(path.join(directory, 'events', file), path.join(directory, name, file));
}
// The worker reads only `defaultTest`; configuration validation asks for a provider.
function writeConfig(name: string, defaultTest: object) {
  const config = { providers: ['echo'], defaultTest };
  return fs.writeFile(path.join(root, name), JSON.stringify(config));
}
async function rows(): Promise<EvaluateResult[]> {
  const summary = await (await Eval.latest())!.toEvaluateSummary();
  return summary.results;
}

beforeAll(() => runDbMigrations());
beforeEach(async () => {
  vi.resetAllMocks();
  await clearEvalTables();
  root = await fs.mkdtemp(path.join(tmpdir(), 'online-worker-'));
  directory = path.join(root, 'online');
  await writeConfig('contains.json', { assert: [{ type: 'contains', value: 'reply' }] });
  // A local judge that answers until the file `outage` appears next to it.
  await fs.writeFile(
    path.join(root, 'judge.mjs'),
    `import { existsSync } from 'node:fs';
export default class Judge {
  id() {
    return 'stub-judge';
  }
  async callApi() {
    return existsSync(new URL('./outage', import.meta.url))
      ? { error: 'simulated judge outage: connection refused' }
      : { output: JSON.stringify({ pass: true, score: 1, reason: 'fine' }) };
  }
}
`,
  );
  await writeConfig('rubric.json', {
    options: { provider: 'file://judge.mjs' },
    assert: [{ type: 'llm-rubric', value: 'Answers the request' }],
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

describe('online worker', () => {
  it('grades the queue as one eval in capture order and does not grade it again', async () => {
    const ids = [await queue('c', 'reply', 3), await queue('a', 'other', 1), await queue('b')];
    expect(await runOnlineWorker(options())).toBe(0);
    expect(await Eval.getMany()).toHaveLength(1);
    const evaluation = (await Eval.latest())!;
    expect(evaluation.config).toMatchObject({ sharing: false, metadata: { online: true } });
    expect((await rows()).map((row) => [row.vars.input, row.success, row.metadata])).toEqual([
      ['task b', true, expect.objectContaining({ onlineEventId: ids[2], agent: 'generic' })],
      ['task a', false, expect.objectContaining({ onlineEventId: ids[1], turnId: 'a' })],
      ['task c', true, expect.objectContaining({ onlineEventId: ids[0], sessionId: 's' })],
    ]);
    expect(logged('info')).toContain(`Online eval ${evaluation.id}: 2 passed, 1 failed, 0 not`);
    for (const name of ['events', 'processing', 'failed']) {
      expect(await folder(name)).toEqual([]);
    }
    expect(logged('info')).not.toContain('No turns are queued');
    expect(await runOnlineWorker(options())).toBe(0);
    expect(logged('info')).toContain('No turns are queued');
    expect(await Eval.getMany()).toHaveLength(1);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it.each(['PROMPTFOO_STRIP_METADATA', 'PROMPTFOO_STRIP_GRADING_RESULT'])(
    'reaches the same verdicts when %s keeps details out of the results',
    async (setting) => {
      vi.stubEnv(setting, 'true');
      await queue('a');
      await queue('b', 'other');
      expect(await runOnlineWorker(options())).toBe(0);
      expect(logged('info')).toContain('1 passed, 1 failed, 0 not graded');
      await queue('c');
      await fs.writeFile(path.join(root, 'outage'), '');
      expect(await runOnlineWorker(options('rubric.json'))).toBe(1);
      expect(logged('info')).toContain('0 passed, 0 failed, 1 not graded');
      expect(await folder('failed')).toHaveLength(1);
    },
  );

  it('keeps turns for a retry when the judge is unavailable', async () => {
    const ids = [await queue('a'), await queue('b', 'reply', 1)];
    await fs.writeFile(path.join(root, 'outage'), '');
    expect(await runOnlineWorker(options('rubric.json'))).toBe(2);
    // The evaluator records a judge error as a failed assertion, so the stats cannot tell.
    expect(await rows()).toEqual([
      expect.objectContaining({ success: false, failureReason: ResultFailureReason.ASSERT }),
      expect.objectContaining({ success: false, failureReason: ResultFailureReason.ASSERT }),
    ]);
    expect((await folder('failed')).sort()).toEqual(ids.map((id) => `${id}.json`).sort());
    expect(await folder('events')).toEqual([]);
    expect(await folder('processing')).toEqual([]);
    expect(logged('error')).toContain(`2 turn(s) could not be graded and were moved to `);
    expect(logged('error')).toContain(path.join(directory, 'failed'));
    expect(logged('error')).toContain('--retry-errors');

    await fs.rm(path.join(root, 'outage'));
    expect(await runOnlineWorker(options('rubric.json'))).toBe(0);
    expect(await folder('failed')).toHaveLength(2);
    expect(await Eval.getMany()).toHaveLength(1);

    expect(await runOnlineWorker({ ...options('rubric.json'), retryErrors: true })).toBe(0);
    expect(await folder('failed')).toEqual([]);
    expect(await Eval.getMany()).toHaveLength(2);
    expect((await rows()).map((row) => row.success)).toEqual([true, true]);
  });

  it('drops a reply that could not be graded once a newer reply of the turn has been', async () => {
    await queue('a', 'reply during the outage');
    await fs.writeFile(path.join(root, 'outage'), '');
    expect(await runOnlineWorker(options('rubric.json'))).toBe(1);
    await fs.rm(path.join(root, 'outage'));
    await queue('a', 'newer reply', 1);
    expect(await runOnlineWorker(options('rubric.json'))).toBe(0);
    expect(await folder('failed')).toEqual([]);
    expect(await runOnlineWorker({ ...options('rubric.json'), retryErrors: true })).toBe(0);
    expect(await Eval.getMany()).toHaveLength(2);
    expect((await rows()).map((row) => row.response?.output)).toEqual(['newer reply']);
  });

  it('keeps the whole batch for a retry when grading cannot start', async () => {
    await writeConfig('broken.json', {
      options: { provider: 'file://missing-judge.mjs' },
      assert: [{ type: 'llm-rubric', value: 'Answers the request' }],
    });
    const id = await queue('a');
    expect(await runOnlineWorker(options('broken.json'))).toBe(1);
    expect(await folder('failed')).toEqual([`${id}.json`]);
    expect(logged('error')).toContain('Online grading failed: ');
  });

  it('keeps the turns, and their text out of the log, when the database fails', async () => {
    const id = await queue('a');
    const cause = new Error('SQLITE_FULL: database or disk is full');
    vi.mocked(gradeTurns).mockRejectedValueOnce(
      new DrizzleQueryError('insert into "prompts" values (?)', ['task a'], cause),
    );
    expect(await runOnlineWorker(options())).toBe(1);
    expect(await folder('failed')).toEqual([`${id}.json`]);
    expect(logged('error')).toContain(`Online grading failed: ${cause.message}`);
    expect(logged('error')).not.toContain('task a');
  });

  it('leaves a turn that another worker claims first to that worker', async () => {
    await queue('a');
    vi.mocked(fs.rename).mockRejectedValueOnce(
      Object.assign(new Error('gone'), { code: 'ENOENT' }),
    );
    expect(await runOnlineWorker(options())).toBe(0);
    expect(gradeTurns).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('carries on when another process has a record open for a moment', async () => {
    const id = await queue('a');
    const locked = Object.assign(new Error('locked'), { code: 'EBUSY' });
    vi.mocked(fs.rename).mockRejectedValueOnce(locked);
    vi.mocked(fs.rm).mockRejectedValueOnce(locked);
    expect(await runOnlineWorker(options())).toBe(0);
    expect((await rows()).map((row) => row.metadata?.onlineEventId)).toEqual([id]);
    expect(await folder('processing')).toEqual([]);
  });

  it('sets an unreadable record aside by name and grades the rest', async () => {
    const id = await queue('a');
    const empty = 'a'.repeat(64);
    const invalid = 'b'.repeat(64);
    await fs.writeFile(path.join(directory, 'events', `${empty}.json`), '');
    await fs.writeFile(path.join(directory, 'events', `${invalid}.json`), '{"version":2}');
    await fs.writeFile(path.join(directory, 'events', 'unpublished.tmp'), 'partial');
    expect(await runOnlineWorker(options())).toBe(2);
    expect((await rows()).map((row) => row.metadata?.onlineEventId)).toEqual([id]);
    expect((await folder('failed')).sort()).toEqual([`${empty}.json`, `${invalid}.json`].sort());
    expect(logged('error')).toContain(`Online turn ${empty} is not a valid record`);
    expect(logged('error')).toContain(`Online turn ${invalid} is not a valid record`);
    expect(await folder('events')).toEqual(['unpublished.tmp']);
  });

  it('grades an interrupted batch again, with the newest reply of each turn', async () => {
    await leave('failed', 'interrupted', 'reply before the interrupted run');
    await leave('processing', 'interrupted', 'reply');
    await leave('processing', 'replaced', 'reply of the interrupted run');
    await queue('replaced', 'newer reply', 1);
    expect(await runOnlineWorker({ ...options(), retryErrors: true })).toBe(0);
    expect((await rows()).map((row) => row.response?.output)).toEqual(['reply', 'newer reply']);
    expect(await folder('processing')).toEqual([]);
    expect(await folder('failed')).toEqual([]);
  });

  it.each(['processing', 'failed'] as const)(
    'keeps a reply that is captured while the worker takes over an older one from %s/',
    async (name) => {
      await leave(name, 'a', 'older reply');
      await queue('b');
      vi.mocked(fs.rename).mockImplementationOnce(async (from, to) => {
        await queue('a', 'newer reply', 1);
        await fs.rename(from, to);
      });
      const retry = { ...options(), retryErrors: true };
      expect(await runOnlineWorker(retry)).toBe(0);
      expect(await runOnlineWorker(retry)).toBe(0);
      expect((await rows()).map((row) => row.response?.output)).toContain('newer reply');
    },
  );

  it('refuses a queue that other users can read', async () => {
    if (process.platform === 'win32') {
      return; // Windows has no POSIX modes to check.
    }
    const id = await queue('a');
    await fs.chmod(directory, 0o755);
    await expect(runOnlineWorker(options())).rejects.toThrow('mode 0700');
    expect(await folder('events')).toEqual([`${id}.json`]);
  });

  it.each([true, false])(
    'leaves an interrupted batch claimed and counts it, whether or not the evaluator rejects: %s',
    async (rejects) => {
      const id = await queue('a');
      const controller = new AbortController();
      vi.mocked(gradeTurns).mockImplementationOnce(async () => {
        controller.abort();
        if (rejects) {
          throw new Error('Operation cancelled');
        }
        return { evalId: 'partial', passed: 1, failed: 0, ungraded: new Set<string>() };
      });
      expect(await runOnlineWorker({ ...options(), signal: controller.signal })).toBe(1);
      expect(vi.mocked(gradeTurns).mock.lastCall?.[2]).toBe(controller.signal);
      expect(await folder('processing')).toEqual([`${id}.json`]);
      expect(await folder('failed')).toEqual([]);
      expect(logger.error).not.toHaveBeenCalled();
      expect(await runOnlineWorker(options())).toBe(0);
      expect((await rows()).map((row) => row.metadata?.onlineEventId)).toEqual([id]);
      expect(await folder('processing')).toEqual([]);
    },
  );

  it('polls for new turns until it is stopped, one eval per poll with work', async () => {
    await queue('first');
    const controller = new AbortController();
    let polls = 0;
    vi.mocked(timers.setTimeout).mockImplementation(async (delay, _value, wait) => {
      expect(delay).toBe(250);
      expect(wait?.signal).toBe(controller.signal);
      polls++;
      if (polls === 1) {
        await queue('second');
      }
      if (polls === 3) {
        controller.abort();
        throw new Error('The operation was aborted'); // As the real timer does when stopped.
      }
    });
    const watching = { ...options(), once: false, interval: 250, signal: controller.signal };
    expect(await runOnlineWorker(watching)).toBe(0);
    expect(polls).toBe(3);
    expect(await Eval.getMany()).toHaveLength(2);
    expect(await folder('events')).toEqual([]);
  });

  it('removes what capture abandoned a week ago, and no file of anyone else', async () => {
    const turn = `${await queue('a')}.json`;
    const event = { hook_event_name: 'UserPromptSubmit', session_id: 's', turn_id: 't' };
    await captureEvent(directory, 'codex', { ...event, prompt: 'abandoned' });
    await captureEvent(directory, 'codex', { ...event, prompt: 'waiting' });
    const [abandoned, waiting] = (await folder('prompts')).sort();
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    for (const [name, mtime] of [
      [`prompts/${abandoned}`, old],
      [`prompts/${abandoned}.x.tmp`, old],
      [`events/${turn}`, old], // A turn waits for a worker as long as it takes.
      [`events/${turn}.x.tmp`, old],
      [`events/${turn}.y.tmp`, new Date()],
      // `--dir` can name a project that has a prompts folder of its own.
      ['prompts/support.txt', old],
      ['events/notes.tmp', old],
    ] as const) {
      await fs.appendFile(path.join(directory, name), '');
      await fs.utimes(path.join(directory, name), mtime, mtime);
    }
    await runOnlineWorker(options());
    expect((await rows()).map((row) => row.vars.input)).toEqual(['task a']);
    expect((await folder('prompts')).sort()).toEqual([waiting, 'support.txt']);
    expect((await folder('events')).sort()).toEqual([`${turn}.y.tmp`, 'notes.tmp']);
  });

  it('does not touch the queue when the configuration has no assertions', async () => {
    await fs.writeFile(path.join(root, 'empty.json'), JSON.stringify({ providers: ['echo'] }));
    const id = await queue('a');
    await expect(runOnlineWorker(options('empty.json'))).rejects.toThrow(
      'must list at least one assertion under defaultTest.assert',
    );
    expect(await folder('events')).toEqual([`${id}.json`]);
  });
});
