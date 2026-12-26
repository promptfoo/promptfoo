import { spawnSync } from 'node:child_process';
import { symlinkSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { minVersion } from 'semver';
import { expect, it } from 'vitest';
import { engines } from '../package.json';
import { configureCliOutput } from '../src/commands/cliOutput';
import { createTempDir, mockProcessEnv, removeTempDir, spoofedNodeVersionEnv } from './util/utils';

const src = path.resolve(__dirname, '../src');
const mainUrl = pathToFileURL(path.join(src, 'main.ts')).href;
const minimum = minVersion(engines.node)!;
const previousMajor = `v${minimum.major - 1}.0.0`;
const unsupported = [previousMajor, 'v23.0.0', 'v24.14.9', 'v25.0.0'];
if (minimum.patch) {
  unsupported.push(`v${minimum.major}.${minimum.minor}.${minimum.patch - 1}`);
} else if (minimum.minor) {
  unsupported.push(`v${minimum.major}.${minimum.minor - 1}.0`);
}

function launch(entry: string, version: string, args: string[] = [], runtime?: 'Bun' | 'Deno') {
  // Capture the settings at the import boundary. The logger reads them during module evaluation.
  const preload = `
    import { registerHooks } from 'node:module';
    ${runtime ? `globalThis.${runtime} = {};` : ''}
    registerHooks({
      load(url, context, next) {
        if (url === ${JSON.stringify(mainUrl)}) {
          const { LOG_LEVEL, PROMPTFOO_LOG_TO_STDERR } = process.env;
          console.log(JSON.stringify([process.argv[1], LOG_LEVEL, PROMPTFOO_LOG_TO_STDERR]));
          return { format: 'module', shortCircuit: true, source: '' };
        }
        return next(url, context);
      }
    });
  `;
  const hook = `data:text/javascript,${encodeURIComponent(preload)}`;
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--import', hook, path.resolve(src, entry), ...args],
    {
      encoding: 'utf8',
      env: { ...process.env, ...spoofedNodeVersionEnv(version), LOG_LEVEL: 'debug' },
      timeout: 30_000,
    },
  );
  if (result.error) {
    throw result.error;
  }
  return result;
}

const shipped = 'entrypoint.ts';
it('reserves stdout for list JSON through a linked installation', () => {
  const dir = createTempDir();
  try {
    const link = path.join(dir, 'linked package');
    symlinkSync(src, link, 'junction');
    const { status, stdout, stderr } = launch(path.join(link, shipped), process.version, [
      'list',
      'evals',
      '--json',
    ]);
    expect(status, stderr).toBe(0);
    expect(JSON.parse(stdout)).toEqual([path.join(src, 'main.js'), 'debug', 'true']);
  } finally {
    removeTempDir(dir);
  }
});

it.each(unsupported)('rejects Node.js %s before loading the CLI', (version) => {
  const { status, stdout, stderr } = launch(shipped, version);
  expect(status, stderr).toBe(1);
  expect(stdout).toBe('');
  expect(stderr).toContain(`Detected: ${version}`);
  expect(stderr).toContain(`Required: ${engines.node}`);
  expect(stderr).toContain('Install a supported Node.js version and try again.');
});

it.each(['node-invalid', `v${minimum.version}-rc.1`])(
  'diagnoses unparseable version %s before loading the CLI',
  (version) => {
    const { status, stdout, stderr } = launch(shipped, version);
    expect(status, stderr).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain(`Unable to parse the current Node.js version: ${version}`);
    expect(stderr).toContain(`Required: ${engines.node}`);
  },
);

it.each(['v24.15.0', 'v26.0.0', 'v27.0.0'])('loads the shipped CLI on Node.js %s', (version) => {
  const { status, stdout, stderr } = launch(shipped, version);
  expect(status, stderr).toBe(0);
  expect(JSON.parse(stdout)[0]).toBe(path.join(src, 'main.js'));
});

it.each(['Bun', 'Deno'] as const)(
  'allows %s even with an unsupported Node.js version',
  (runtime) => {
    const { status, stdout, stderr } = launch(shipped, previousMajor, [], runtime);
    expect(status, stderr).toBe(0);
    expect(JSON.parse(stdout)[0]).toBe(path.join(src, 'main.js'));
  },
);

const launchers = [
  [shipped, 'main.js'],
  ['localEntrypoint.ts', 'main.ts'],
];

it.each([
  ['code-scans run . --json', 'error', 'true'],
  ['--env-file settings.env list evals -n 1 --json', 'debug', 'true'],
  ['list datasets --verbose --json', 'debug', 'true'],
  ['list prompts --env-path --json', 'debug', undefined],
  ['list prompts -vn --json', 'debug', undefined],
  ['list prompts -vvn 1 --json', 'debug', 'true'],
  ['list evals -- --json', 'debug', undefined],
  ['list unknown --json', 'debug', undefined],
  ['eval --json', 'debug', undefined],
] as const)('configures early logging for %s', (args, level, redirect) => {
  const restore = mockProcessEnv({ LOG_LEVEL: 'debug', PROMPTFOO_LOG_TO_STDERR: undefined });
  try {
    configureCliOutput(args.split(' '));
    expect(process.env.LOG_LEVEL).toBe(level);
    expect(process.env.PROMPTFOO_LOG_TO_STDERR).toBe(redirect);
  } finally {
    restore();
  }
});

it.each(launchers)(
  '%s reserves stdout before loading the CLI for a structured scan',
  (entry, cli) => {
    const { status, stdout, stderr } = launch(entry, `v${minimum.version}`, [
      'code-scans',
      'run',
      '.',
      '--json',
      '--verbose',
    ]);
    expect(status, stderr).toBe(0);
    expect(JSON.parse(stdout)).toEqual([path.join(src, cli), 'error', 'true']);
  },
);

it.each(launchers)(
  '%s preserves ordinary logging and accepts a Node.js build suffix',
  (entry, cli) => {
    const { status, stdout, stderr } = launch(entry, `v${minimum.version}+build.1`, [
      'eval',
      '--verbose',
    ]);
    expect(status, stderr).toBe(0);
    expect(JSON.parse(stdout)).toEqual([path.join(src, cli), 'debug', null]);
  },
);

for (const [entry, cli] of launchers) {
  it.each(['evals', 'prompts', 'datasets'])(
    `${entry} reserves stdout for list %s --json without changing the log level`,
    (kind) => {
      const { status, stdout, stderr } = launch(entry, `v${minimum.version}`, [
        'list',
        kind,
        '--json',
      ]);
      expect(status, stderr).toBe(0);
      expect(JSON.parse(stdout)).toEqual([path.join(src, cli), 'debug', 'true']);
    },
  );
}
