import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { minVersion } from 'semver';
import { expect, it } from 'vitest';
import { engines } from '../package.json';
import { requestsComparisonJson } from '../src/cliOutput';
import { spoofedNodeVersionEnv } from './util/utils';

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

function launch(
  entry: string | string[],
  version: string,
  args: string[] = [],
  runtime?: 'Bun' | 'Deno',
) {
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
  const script = typeof entry === 'string' ? [path.join(src, entry)] : entry;
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--import', hook, ...script, ...args],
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

it('preserves host logging when the shipped launcher is imported', () => {
  const entry = pathToFileURL(path.join(src, shipped)).href;
  const { status, stdout, stderr } = launch(
    ['--input-type=module', '-e', `await import(${JSON.stringify(entry)})`, 'host.mjs'],
    `v${minimum.version}`,
    ['compare', 'a.json', 'b.json', '--json'],
  );
  expect(status, stderr).toBe(0);
  expect(JSON.parse(stdout)).toEqual([path.join(src, 'main.js'), 'debug', null]);
});

it('reserves stdout only for a comparison with an active JSON flag', () => {
  expect(requestsComparisonJson(['--env-file', 'dev.env', 'compare', 'a', 'b', '--json'])).toBe(
    true,
  );
  expect(requestsComparisonJson(['--env-path', 'compare', 'eval', '--json'])).toBe(false);
  expect(requestsComparisonJson(['eval', 'compare', '--json'])).toBe(false);
  expect(requestsComparisonJson(['compare', 'a', '--', '--json'])).toBe(false);
  expect(requestsComparisonJson(['compare', 'a', 'b'])).toBe(false);
});

it.each(launchers)('%s keeps verbose comparison logs off stdout', (entry, cli) => {
  const { status, stdout, stderr } = launch(entry, `v${minimum.version}`, [
    '--verbose',
    'compare',
    'a.json',
    'b.json',
    '--json',
  ]);
  expect(status, stderr).toBe(0);
  expect(JSON.parse(stdout)).toEqual([path.join(src, cli), 'debug', 'true']);
});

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
