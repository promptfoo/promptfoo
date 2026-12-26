import { createHash } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';

import confirm from '@inquirer/confirm';
import { Command } from 'commander';
import { beforeAll, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { deleteCommand } from '../../src/commands/delete';
import { listCommand } from '../../src/commands/list';
import { showCommand } from '../../src/commands/show';
import { getDb } from '../../src/database/index';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import * as database from '../../src/util/database';
import {
  createCompletedPrompt,
  createEvaluateResult,
  createPromptMetrics,
} from '../factories/eval';
import { clearEvalTables } from '../util/evalDb';

import type { TestCasesWithMetadata } from '../../src/types/index';

vi.mock('@inquirer/confirm', () => ({ default: vi.fn() }));
vi.mock('../../src/telemetry');

const id = (str: string) => createHash('sha256').update(str).digest('hex');
const short = (str: string) => str.slice(0, 6);
const dataset = (city: string) => [{ vars: { city } }];
const rome = id(JSON.stringify(dataset('Rome')));
const oslo = id(JSON.stringify(dataset('Oslo')));
const earlier = id('Earlier');
const first = id('First');
const better = id('Better');

async function save(name: string, city: string, time: number, ...labels: string[]) {
  const prompts = labels.map((text, index) =>
    createCompletedPrompt(text, {
      metrics: createPromptMetrics({
        score: index ? 0.875 : 0,
        testPassCount: 1,
        testFailCount: 2,
        testErrorCount: 1,
      }),
    }),
  );
  const config = { description: name + ' run', tests: dataset(city) };
  const evaluation = await Eval.create(config, prompts, {
    id: name,
    author: null,
    createdAt: new Date(time),
    completedPrompts: prompts,
    vars: ['city'],
  });
  for (const [promptIdx, prompt] of prompts.entries()) {
    await evaluation.addResult(
      createEvaluateResult({
        prompt,
        promptIdx,
        vars: { city },
        testCase: config.tests[0],
        response: { output: city + ' reply' },
      }),
    );
  }
  return evaluation;
}

async function seed() {
  await save('eval-a', 'Rome', 1000, 'Earlier');
  await save('eval-b', 'Oslo', 2000, 'First', 'Better');
}

beforeAll(async () => {
  await runDbMigrations();
});
beforeEach(async () => {
  await clearEvalTables();
  const saved = process.exitCode;
  onTestFinished(() => {
    process.exitCode = saved;
    vi.restoreAllMocks();
  });
});

async function run(...args: string[]) {
  const program = new Command();
  listCommand(program);
  showCommand(program);
  deleteCommand(program);
  const info = vi.spyOn(logger, 'info').mockImplementation(() => logger);
  const error = vi.spyOn(logger, 'error').mockImplementation(() => logger);
  process.exitCode = 0;
  try {
    await program.parseAsync(args, { from: 'user' });
    const lines = info.mock.calls.map(([text]) => stripVTControlCharacters(String(text)));
    return {
      code: process.exitCode,
      lines,
      stdout: lines.join('\n'),
      stderr: error.mock.calls.map(([text]) => text).join('\n'),
    };
  } finally {
    info.mockRestore();
    error.mockRestore();
  }
}

async function ok(...args: string[]) {
  const result = await run(...args);
  expect(result.code, result.stderr).toBe(0);
  return result;
}

it.each([
  ['evals', ['eval-b', 'eval-a'], ['eval-b']],
  ['prompts', [earlier, better], [better]],
  ['datasets', [oslo, rome], [oslo]],
] as const)(
  'prints only full %s IDs in script output, honoring the display limit',
  async (kind, all, latest) => {
    await save('eval-a', 'Rome', 1000, 'Earlier');
    await save('eval-b', 'Oslo', 2000, 'Better');
    expect((await ok('list', kind, '--ids-only')).lines).toEqual(all);
    expect((await ok('list', kind, '--ids-only', '-n', '1')).lines).toEqual(latest);
  },
);

async function listJson(resource: string, ...args: string[]): Promise<unknown> {
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((_text, _encoding, done) => {
    done?.(null);
    return true;
  });
  try {
    expect((await ok('list', resource, '--json', ...args)).lines).toEqual([]);
    expect(stdout).toHaveBeenCalledOnce();
    return JSON.parse(String(stdout.mock.calls[0][0]));
  } finally {
    stdout.mockRestore();
  }
}

it.each([
  ['evals', true],
  ['prompts', false],
  ['datasets', true],
] as const)('waits for a slow pipe before completing list %s --json', async (resource, ready) => {
  let flushed = false;
  vi.spyOn(process.stdout, 'write').mockImplementationOnce((_text, _encoding, done) => {
    setImmediate(() => {
      flushed = true;
      done?.(null);
    });
    return ready;
  });
  await ok('list', resource, '--json');
  expect(flushed).toBe(true);
});

it('propagates a failed JSON write', async () => {
  vi.spyOn(process.stdout, 'write').mockImplementationOnce((_text, _encoding, done) => {
    done?.(new Error('pipe closed'));
    return false;
  });
  await expect(run('list', 'evals', '--json')).rejects.toThrow('pipe closed');
});

it('outputs full eval metadata as JSON, oldest first', async () => {
  const newer = 'eval-newer-' + 'long-description-'.repeat(10);
  await save('eval-older-full-id', 'Rome', 1000);
  await save(newer, 'Oslo', 2000, 'Full prompt');
  expect(await listJson('evals')).toEqual([
    { id: 'eval-older-full-id', description: 'eval-older-full-id run', promptIds: [], vars: [] },
    { id: newer, description: newer + ' run', promptIds: [id('Full prompt')], vars: ['city'] },
  ]);
});

it('outputs prompt metadata as JSON without shortening IDs or text', async () => {
  const raw = 'Long prompt '.repeat(12);
  for (const [index, name] of ['eval-0', 'eval-1', 'full-eval-id'].entries()) {
    await save(name, 'Rome', (index + 1) * 1000, raw);
  }
  expect(await listJson('prompts')).toEqual([
    { id: id(raw), raw, evalCount: 3, recentEvalId: 'full-eval-id' },
  ]);
});

it('limits evals before grouping and keeps the dataset prompt order when the last scores best', async () => {
  await seed();
  expect(await listJson('datasets', '-n', '1')).toEqual([
    {
      id: oslo,
      bestPromptId: better,
      evalCount: 1,
      promptIds: [first, better],
      recentEvalId: 'eval-b',
    },
  ]);
});

it('outputs dataset metadata as JSON including full prompt IDs', async () => {
  const datasets: TestCasesWithMetadata[] = [
    {
      id: 'dataset-empty',
      testCases: [],
      prompts: [],
      count: 0,
      recentEvalDate: new Date('2025-01-01T00:00:00.000Z'),
      recentEvalId: 'eval-001',
    },
    {
      id: 'dataset-full-id',
      testCases: [],
      prompts: [
        {
          id: 'prompt-full-id',
          evalId: 'eval-999',
          prompt: { raw: 'Hello', label: 'Hello', provider: 'echo' },
        },
      ],
      count: 2,
      recentEvalDate: new Date('2025-01-02T00:00:00.000Z'),
      recentEvalId: 'eval-999',
    },
  ];

  vi.spyOn(database, 'getTestCases').mockResolvedValue(datasets);
  expect(await listJson('datasets')).toEqual([
    {
      id: 'dataset-full-id',
      bestPromptId: 'prompt-full-id',
      evalCount: 2,
      promptIds: ['prompt-full-id'],
      recentEvalId: 'eval-999',
    },
    {
      id: 'dataset-empty',
      bestPromptId: null,
      evalCount: 0,
      promptIds: [],
      recentEvalId: 'eval-001',
    },
  ]);
});

it('prints a full generated eval ID in all three tables', async () => {
  const evalId = 'eval-Ab12Cd-2026-07-30T11:35:27';
  await save(evalId, 'Rome', 1000, 'Earlier');
  for (const kind of ['evals', 'prompts', 'datasets']) {
    expect((await ok('list', kind)).stdout, kind).toContain(evalId);
  }
});

it('lists the oldest eval first with its prompt and variable names', async () => {
  await seed();
  const { stdout } = await ok('list', 'evals');
  expect(stdout).toMatch(new RegExp('eval-a.*eval-a run.*' + short(earlier) + '.*city'));
  expect(stdout).toContain('eval-b run');
  expect(stdout.indexOf('eval-a')).toBeLessThan(stdout.indexOf('eval-b'));
  expect(stdout).toContain('promptfoo show eval');
});

it('shows usage count and most recent run for a shared prompt and the best prompt for a dataset', async () => {
  await save('eval-0', 'Oslo', 500, 'First');
  await save('eval-a', 'Oslo', 1000, 'First');
  await save('eval-b', 'Oslo', 2000, 'First', 'Better');
  const prompts = (await ok('list', 'prompts')).stdout;
  expect(prompts).toMatch(new RegExp(short(first) + '.*First.*3.*eval-b'));
  expect(prompts).toMatch(new RegExp(short(better) + '.*Better.*1.*eval-b'));
  const datasets = (await ok('list', 'datasets')).stdout;
  expect(datasets).toMatch(new RegExp(short(oslo) + '.*' + short(better) + '.*3.*2.*eval-b'));
});

it('limits prompt text to a 100-character preview while retaining the full ID in script output', async () => {
  const prompt = '@ '.repeat(55);
  await save('eval-a', 'Rome', 1000, prompt);
  const table = (await ok('list', 'prompts')).stdout;
  expect(table.match(/@/g)).toHaveLength(50);
  expect(table).toContain('...');
  expect(table).toContain('promptfoo show prompt');
  expect((await ok('list', 'prompts', '--ids-only')).lines).toEqual([id(prompt)]);
});

it('propagates failed database reads for each kind of ID listing', async () => {
  const db = await getDb();
  await db.run('ALTER TABLE evals RENAME TO unavailable');
  try {
    for (const kind of ['evals', 'prompts', 'datasets']) {
      await expect(run('list', kind, '--ids-only')).rejects.toThrow(/evals/);
    }
  } finally {
    await db.run('ALTER TABLE unavailable RENAME TO evals');
  }
});

it.each([['show'], ['show', 'eval']])(
  '%s selects a specified run or defaults to the latest',
  async (...command) => {
    await seed();
    const latest = (await ok(...command)).stdout;
    expect(latest).toContain('Eval eval-b');
    expect(latest).toContain('Oslo reply');
    expect(latest).toContain('2 prompts');
    expect(latest).not.toContain('Rome reply');
    const chosen = (await ok(...command, 'eval-a')).stdout;
    expect(chosen).toContain('Rome reply');
    expect(chosen).not.toContain('Oslo reply');
  },
);

it('selects a recent eval when its id is also a prompt hash prefix', async () => {
  await seed();
  const prefix = short(earlier);
  await save(prefix, 'Paris', 3000, 'Collision');
  expect((await ok('show', prefix)).stdout).toContain('Paris reply');
  await ok('delete', prefix);
  expect((await ok('show', prefix)).lines).toContain('Prompt ' + prefix);
});

it.each(['prompt', 'dataset'])(
  'shows %s matches for short and full IDs and includes errors in the pass rate',
  async (kind) => {
    await seed();
    const [hash, link] = kind === 'prompt' ? [better, oslo] : [oslo, better];
    for (const args of [[short(hash)], [kind, hash]]) {
      const output = (await ok('show', ...args)).stdout;
      const heading = kind === 'prompt' ? 'Prompt ' : 'Dataset ';
      expect(output.split('\n')).toContain(heading + args.at(-1));
      expect(output).toMatch(
        new RegExp(
          'eval-b.*' + short(link) + '.*0\\.88.*25\\.00%.*1.*2 \\(' + String.raw`\+1 errors\)`,
        ),
      );
      expect(output).not.toContain('eval-a');
      if (kind === 'prompt') {
        expect(output).toContain('Better');
      }
    }
  },
);

it.each([
  ['show', 'missing'],
  ['show', 'prompt', 'missing'],
  ['show', 'dataset', 'missing'],
  ['show', 'eval', 'missing'],
  ['delete', 'missing'],
  ['delete', 'eval', 'missing'],
])('reports a missing resource for %s %s', async (...args) => {
  await seed();
  expect(await run(...args)).toMatchObject({ code: 1, stderr: expect.stringContaining('missing') });
  expect(await Eval.findById('eval-a')).toBeDefined();
});

it.each([['show'], ['show', 'eval'], ['delete', 'eval', 'latest']])(
  '%s reports an empty database',
  async (...args) => {
    expect(await run(...args)).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('No eval'),
    });
  },
);

it.each([
  [['eval-a'], 'eval-b'],
  [['eval', 'eval-a'], 'eval-b'],
  [['eval', 'latest'], 'eval-a'],
] as const)('delete %j removes only the selected run', async (args, keep) => {
  await seed();
  const removed = keep === 'eval-a' ? 'eval-b' : 'eval-a';
  expect((await ok('delete', ...args)).stdout).toContain(removed);
  expect((await Eval.getMany()).map((row) => row.id)).toEqual([keep]);
});

it('keeps every run after declining delete all and clears them after confirmation', async () => {
  await seed();
  vi.mocked(confirm).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await ok('delete', 'eval', 'all');
  expect((await Eval.getMany()).map((row) => row.id)).toEqual(['eval-b', 'eval-a']);
  await ok('delete', 'eval', 'all');
  expect(await Eval.getMany()).toEqual([]);
});

it('reports a failed deletion and leaves the run readable', async () => {
  await seed();
  const db = await getDb();
  await db.run(
    "CREATE TRIGGER fail_delete BEFORE DELETE ON evals BEGIN SELECT RAISE(ABORT, 'blocked'); END",
  );
  try {
    expect(await run('delete', 'eval', 'eval-a')).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('eval-a'),
    });
    expect((await ok('show', 'eval-a')).stdout).toContain('Rome reply');
  } finally {
    await db.run('DROP TRIGGER fail_delete');
  }
});
