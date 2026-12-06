import { beforeEach, describe, expect, it } from 'vitest';
import {
  detectInstaller,
  isRunningUnderNpx,
  promptfooCommand,
} from '../../src/util/promptfooCommand';
import { mockProcessEnv } from './utils';

beforeEach(() => {
  const restoreEnv = mockProcessEnv({
    npm_execpath: undefined,
    npm_lifecycle_script: undefined,
    npm_config_prefix: undefined,
    npm_config_user_agent: undefined,
  });
  const executable = process.execPath;
  process.execPath = '/usr/local/bin/node';
  return () => {
    process.execPath = executable;
    restoreEnv();
  };
});

const npmAgent = 'npm/10.8.2 node/v18.20.4';

describe('installer detection', () => {
  it.each([
    ['npm_execpath', '/usr/local/lib/node_modules/npm/bin/npx-cli.js'],
    ['npm_lifecycle_script', 'npx promptfoo eval'],
  ])('recognizes npx from %s even with an npm user agent', (key, value) => {
    mockProcessEnv({ [key]: value, npm_config_user_agent: npmAgent });
    expect(detectInstaller()).toBe('npx');
  });

  it('recognizes the npx executable path', () => {
    process.execPath = '/home/user/.npm/_npx/123/node_modules/.bin/node';
    expect(detectInstaller()).toBe('npx');
  });

  it('recognizes a Homebrew executable without npm metadata', () => {
    process.execPath = '/usr/local/Homebrew/bin/node';
    expect(detectInstaller()).toBe('brew');
  });

  it.each([
    ['npm_config_prefix', '/usr/local/Homebrew/Cellar/node/20.0.0/bin', 'brew'],
    ['npm_config_prefix', 'C:\\tools\\homebrew\\cellar\\node', 'brew'],
    ['npm_config_user_agent', 'npx/10.5.0 npm/10.8.2 node/v18.20.4', 'npx'],
    ['npm_config_user_agent', npmAgent, 'npm-global'],
    ['npm_config_user_agent', 'yarn/1.22.0', 'unknown'],
  ])('recognizes %s=%s as %s', (key, value, installer) => {
    mockProcessEnv({ [key]: value });
    expect(detectInstaller()).toBe(installer);
  });

  it('does not infer an installer without npm metadata', () => {
    expect(detectInstaller()).toBe('unknown');
  });
});

it.each([
  [{ npm_execpath: '/bin/npx' }, true, 'npx promptfoo@latest'],
  [{ npm_config_prefix: '/usr/local/Homebrew/bin' }, false, 'promptfoo'],
  [{ npm_config_user_agent: npmAgent }, false, 'promptfoo'],
  [{}, false, 'promptfoo'],
] as const)('builds the next command for %j', (env, npx, base) => {
  mockProcessEnv(env);
  expect(isRunningUnderNpx()).toBe(npx);
  expect(promptfooCommand('')).toBe(base);
  expect(promptfooCommand('redteam eval -c config.yaml')).toBe(
    `${base} redteam eval -c config.yaml`,
  );
});
