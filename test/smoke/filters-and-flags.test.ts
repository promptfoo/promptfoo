import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { beforeEach, expect, it, onTestFinished } from 'vitest';
import { ROOT_DIR, runCli } from './runCli';

import type { OutputFile } from '../../src/types/index';

const fixtures = join(__dirname, 'fixtures', 'configs');
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'promptfoo-flags-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
});

function evaluate(config: string | null, flags: string[], exit = 0, extension = 'json') {
  const file = join(dir, randomUUID() + '.' + extension);
  const args = config ? ['-c', join(fixtures, config)] : [];
  const { exitCode, stdout, stderr } = runCli(
    ['eval', ...args, '-o', file, '--no-cache', ...flags],
    {
      cwd: config?.endsWith('.yaml') ? fixtures : ROOT_DIR,
      env: { PROMPTFOO_CONFIG_DIR: dir, IS_TESTING: '', LOG_LEVEL: 'info' },
    },
  );
  expect(exitCode, stdout + stderr).toBe(exit);
  const report: OutputFile = JSON.parse(readFileSync(file, 'utf8'));
  const rows = report.results.results.sort((a, b) => a.testIdx - b.testIdx);
  return { file, stdout, report, rows, outputs: rows.map((row) => row.response?.output) };
}

const alice = 'Hello Alice, you are a admin';
const bob = 'Hello Bob, you are a user';
const charlie = 'Hello Charlie, you are a admin';
const diana = 'Hello Diana, you are a guest';
const eve = 'Hello Eve, you are a user';
const everyone = [alice, bob, charlie, diana, eve];
const metadata = (...values: string[]) => values.flatMap((v) => ['--filter-metadata', v]);

it.each([
  [
    ['--filter-first-n', '2'],
    [alice, bob],
  ],
  [['--filter-first-n', '100'], everyone],
  [
    ['--filter-range', '1:3'],
    [bob, charlie],
  ],
  [['--filter-range', '0:0'], []],
  [
    ['--filter-pattern', 'user.*test'],
    [alice, bob],
  ],
  [
    ['--filter-pattern', 'profile|guest|settings', '--filter-first-n', '2'],
    [bob, diana],
  ],
  [
    ['--filter-metadata-any', 'category=auth', '--filter-metadata-any', 'priority=high'],
    [alice, charlie, diana],
  ],
  [metadata('category=auth'), [alice, diana]],
  [metadata('priority=hig'), [alice, charlie]],
  [metadata('tags=security'), [eve]],
  [metadata('category=auth', 'priority=high'), [alice]],
  [metadata('category=auth,profile', 'priority=high,medium'), [alice, bob]],
  [metadata('category=auth', 'priority=medium'), []],
  [metadata('category=settings', 'priority=medium', 'tags=security'), [eve]],
])('selects the expected rows for %j', (flags, expected) => {
  const { outputs, rows } = evaluate('multi-test.yaml', flags);
  expect(outputs).toEqual(expected);
  for (const row of rows) {
    expect(row).toMatchObject({ success: true, score: 1 });
    expect(row.error).toBeFalsy();
  }
});

it('reports zero passes and failures when the pattern matches nothing', () => {
  const { stdout, outputs } = evaluate('multi-test.yaml', ['--filter-pattern', 'nonexistent12345']);
  expect(outputs).toEqual([]);
  expect(stdout).toContain('0 passed');
  expect(stdout).toContain('0 failed');
});

it.each(['category=,auth', 'category=auth,', 'category=auth,,profile'])(
  'rejects an empty metadata alternative in %s',
  (filter) => {
    const { exitCode, stdout, stderr } = runCli(
      ['eval', '-c', join(fixtures, 'multi-test.yaml'), '--no-cache', ...metadata(filter)],
      { env: { PROMPTFOO_CONFIG_DIR: dir } },
    );
    expect(exitCode).not.toBe(0);
    expect(stdout + stderr).toContain('--filter-metadata has an empty value');
    expect(stdout + stderr).not.toContain(filter);
  },
);

it.each([
  ['config-base.yaml', ['--filter-range', '0:0'], []],
  [
    'scenarios.yaml',
    ['--filter-range', '1:3'],
    ['Hello Bob, welcome to California', 'Hello Claude, welcome to Paris'],
  ],
  ['range-command-line-options.json', [], ['Hello Bob', 'Hello Charlie']],
  [
    'var-test.yaml',
    ['--var', 'name=Alice', '--var', 'age=30', '--var', 'city=Boston'],
    ['Name: Alice, Age: 30, City: Boston'],
  ],
  [
    'var-override-test.yaml',
    ['--var', 'name=VarName', '--var', 'role=VarRole'],
    ['Name: TestDefinedName, Role: VarRole'],
  ],
  ['prompt-modification.yaml', ['--prompt-prefix', 'PREFIX_'], ['PREFIX_MIDDLE']],
  ['prompt-modification.yaml', ['--prompt-suffix', '_SUFFIX'], ['MIDDLE_SUFFIX']],
  [
    'prompt-modification.yaml',
    ['--prompt-prefix', 'START_', '--prompt-suffix', '_END'],
    ['START_MIDDLE_END'],
  ],
  [null, ['--providers', 'echo', '--prompts', 'Hello World'], ['Hello World']],
] as const)('renders %s with %j', (config, flags, expected) => {
  expect(evaluate(config, [...flags]).outputs).toEqual(expected);
});

function sample(...flags: string[]) {
  const { outputs } = evaluate('multi-test.yaml', ['--filter-sample', '3', ...flags]);
  expect(outputs).toHaveLength(3);
  expect(new Set(outputs).size).toBe(3);
  expect(everyone).toEqual(expect.arrayContaining(outputs));
  return outputs;
}

it('samples distinct configured rows without a seed', () => {
  sample();
});

it('repeats the sample with the same seed', () => {
  expect(sample('--filter-sample-seed', '42')).toEqual(sample('--filter-sample-seed', '42'));
});

it.each([
  ['echo', ['Echo Provider', 'Custom Echo', 'Test Provider']],
  ['Custom.*', ['Custom Echo']],
] as const)('filters providers by %s', (pattern, labels) => {
  const { rows } = evaluate('multi-provider.yaml', ['--filter-providers', pattern]);
  expect(rows.map((r) => r.provider.label).sort()).toEqual([...labels].sort());
});

it.each([
  [['provider-alpha'], ['alpha-echo']],
  [
    ['provider-alpha', 'provider-gamma'],
    ['alpha-echo', 'gamma-echo'],
  ],
  [
    ['provider-alpha', 'echo'],
    ['alpha-echo', 'echo'],
  ],
])('preserves configured identities and bare providers for %j', (names, ids) => {
  const { rows, outputs } = evaluate('providers-with-config.yaml', ['--providers', ...names]);
  expect(rows.map((r) => r.provider.id).sort()).toEqual(ids);
  expect(outputs).toEqual(ids.map(() => 'Hello World'));
});

it('writes both reports and suppresses the terminal table only when requested', () => {
  const csv = join(dir, 'results.csv');
  const { outputs, stdout } = evaluate('basic.yaml', ['-o', csv, '--no-table']);
  expect(outputs).toEqual(['Hello World']);
  expect(readFileSync(csv, 'utf8')).toContain('Hello World');
  expect(stdout).not.toMatch(/[┌│]/);
});

it('honors --no-write without losing the output file or changing the saved evaluation', () => {
  const saved = evaluate('basic.yaml', ['--description', 'Saved run']);
  expect(saved.stdout).toMatch(/[┌│]/);
  expect(saved.report.config.description).toBe('Saved run');
  const preview = evaluate('basic.yaml', ['--no-write']);
  expect(preview.outputs).toEqual(['Hello World']);
  const db = new DatabaseSync(join(dir, 'promptfoo.db'), { readOnly: true });
  try {
    expect(db.prepare('SELECT id, description FROM evals').all()).toEqual([
      { id: saved.report.evalId, description: 'Saved run' },
    ]);
  } finally {
    db.close();
  }
});

it('merges and overrides configured tags', () => {
  const { report } = evaluate('tag-test.yaml', [
    '--tag',
    'build=cli-build',
    '--tag',
    'run-id=ci-123',
  ]);
  expect(report.config.tags).toEqual({
    build: 'cli-build',
    team: 'evals',
    source: 'smoke-default',
    'run-id': 'ci-123',
  });
});

it.each(['json', 'JsOn'])('reruns only the failed rows from a .%s report', (extension) => {
  const first = evaluate('failing-tests.yaml', [], 100, extension);
  expect(first.rows.map((r) => r.success)).toEqual([true, false, true, false]);
  const retry = evaluate('failing-tests.yaml', ['--filter-failing', first.file], 100);
  expect(retry.outputs).toEqual(['Hello Bob', 'Hello Diana']);
  expect(retry.rows.map((r) => r.success)).toEqual([false, false]);
});
