import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { minVersion } from 'semver';
import { expect, it, vi } from 'vitest';
import { engines, version as packageVersion } from '../package.json';
import { getStandaloneVersion, VERSION } from '../src/commands/version';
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
  entry: string,
  version: string,
  args: string[] = [],
  { runtime, rejectMain }: { runtime?: 'Bun' | 'Deno'; rejectMain?: boolean } = {},
) {
  // Capture the settings at the import boundary. The logger reads them during module evaluation.
  const preload = `
    import assert from 'node:assert/strict';
    import { registerHooks } from 'node:module';
    ${runtime ? `globalThis.${runtime} = {};` : ''}
    const argv = [...process.argv];
    if (${Boolean(rejectMain)}) {
      process.on('exit', () => assert.deepEqual(process.argv, argv));
    }
    registerHooks({
      load(url, context, next) {
        if (url === ${JSON.stringify(mainUrl)}) {
          if (${Boolean(rejectMain)}) {
            throw new Error('Standalone version check loaded main');
          }
          assert.deepEqual(process.argv.slice(2), argv.slice(2));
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
    ['--import', 'tsx', '--import', hook, path.join(src, entry), ...args],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        ...spoofedNodeVersionEnv(version),
        LOG_LEVEL: 'debug',
        npm_package_version: packageVersion,
      },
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
    const { status, stdout, stderr } = launch(shipped, previousMajor, [], { runtime });
    expect(status, stderr).toBe(0);
    expect(JSON.parse(stdout)[0]).toBe(path.join(src, 'main.js'));
  },
);

const launchers = [
  [shipped, 'main.js'],
  ['localEntrypoint.ts', 'main.ts'],
];

const forwardedArgs = [
  ['eval', '--version'],
  ['--', '--version'],
  ['--version', 'eval'],
];

it('returns the shared version only for standalone version flags', () => {
  expect(getStandaloneVersion(['--version'])).toBe(VERSION);
  expect(getStandaloneVersion(['-V'])).toBe(VERSION);
  for (const args of [[], ['--help'], ['eval'], ['--version', '--help'], ...forwardedArgs]) {
    expect(getStandaloneVersion(args)).toBeUndefined();
  }
});

it('preserves the local launcher arguments when writing the version', async () => {
  const originalArgv = process.argv;
  const args = [process.execPath, path.join(src, 'localEntrypoint.ts'), '--version'];
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    process.argv = [...args];
    await import('../src/localEntrypoint');
    expect(write).toHaveBeenCalledWith(`${VERSION}\n`);
    expect(process.argv).toEqual(args);
  } finally {
    process.argv = originalArgv;
    write.mockRestore();
  }
});

it.each(launchers)('%s prints only the version without loading main', (entry) => {
  for (const flag of ['--version', '-V']) {
    const { status, stdout, stderr } = launch(entry, `v${minimum.version}`, [flag], {
      rejectMain: true,
    });
    expect(status, stderr).toBe(0);
    expect(stdout).toBe(`${packageVersion}\n`);
    expect(stderr).toBe('');
  }
});

it.each(launchers.flatMap(([entry, cli]) => forwardedArgs.map((args) => ({ entry, cli, args }))))(
  '$entry forwards $args to the parser',
  ({ entry, cli, args }) => {
    const { status, stdout, stderr } = launch(entry, `v${minimum.version}`, args);
    expect(status, stderr).toBe(0);
    expect(JSON.parse(stdout)[0]).toBe(path.join(src, cli));
  },
);

it.each(['--version', '-V'])('checks the Node.js runtime before answering %s', (flag) => {
  const { status, stdout, stderr } = launch(shipped, previousMajor, [flag]);
  expect(status).toBe(1);
  expect(stdout).toBe('');
  expect(stderr).toContain(`Required: ${engines.node}`);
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
