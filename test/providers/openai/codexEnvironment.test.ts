import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import cliState from '../../../src/cliState';
import { loadApiProvider } from '../../../src/providers/index';
import { OpenAICodexAppServerProvider } from '../../../src/providers/openai/codex-app-server';
import { OpenAICodexSDKProvider } from '../../../src/providers/openai/codex-sdk';
import { providerRegistry } from '../../../src/providers/providerRegistry';
import { mockProcessEnv } from '../../util/utils';
import { createMockAppServer, type MockAppServer } from '../appServerTestUtils';
import { createCodexCli, interceptSpawn } from './codexFixture';

import type { ApiProvider } from '../../../src/types/index';

const pathKey = process.platform === 'win32' ? 'Path' : 'PATH';
const masks = { OPENAI_API_KEY: '', CODEX_API_KEY: '' };
const suite = { OPENAI_API_KEY: 'suite-openai', OPENAI_API_HOST: 'suite.example.invalid' };

function sdk() {
  const cli = createCodexCli();
  cli.install();
  return () => cli.requests.at(-1)!.env;
}

function appServer() {
  let server: MockAppServer;
  let env: NodeJS.ProcessEnv;
  interceptSpawn((_executable, _args, options) => {
    env = options.env!;
    server = createMockAppServer({ autoReplyThread: 'thread', autoReplyText: 'Response' });
    return server.proc;
  });
  return (key?: string) => {
    const logins = server.requests('account/login/start').map((m) => m.params);
    expect(logins).toEqual(key ? [{ type: 'apiKey', apiKey: key }] : []);
    return env;
  };
}

beforeEach(() => mockProcessEnv({ OPENAI_API_KEY: 'host-openai', CODEX_API_KEY: 'host-codex' }));
afterEach(() => providerRegistry.shutdownAll());

describe.each([
  ['SDK', OpenAICodexSDKProvider, sdk, ['codex', 'codex-sdk']],
  ['app server', OpenAICodexAppServerProvider, appServer, ['codex-app-server', 'codex-desktop']],
] as const)('Codex %s environment', (kind, Provider, install, routes) => {
  let launchEnv: (key?: string) => NodeJS.ProcessEnv;
  beforeEach(() => {
    launchEnv = install();
  });

  async function check(
    provider: ApiProvider,
    key?: string,
    cliKeys: readonly (string | undefined)[] = [key, key],
  ) {
    await expect(provider.callApi('Test')).resolves.toMatchObject({ output: 'Response' });
    const env = launchEnv(key);
    expect([env.OPENAI_API_KEY, env.CODEX_API_KEY]).toEqual(cliKeys);
    return env;
  }

  function checkPath(env: NodeJS.ProcessEnv, expected: string) {
    const launchPath = env[pathKey] ?? env.PATH;
    // The SDK prepends the bundled Codex search path.
    if (kind === 'SDK') {
      expect(launchPath === expected || launchPath?.endsWith(path.delimiter + expected)).toBe(true);
    } else {
      expect(launchPath).toBe(expected);
    }
  }

  it.each([
    [{ inherit_process_env: false }, undefined, undefined],
    [{ inherit_process_env: true }, undefined, undefined],
    [
      { inherit_process_env: true, cli_env: { CODEX_API_KEY: 'cli-key' } },
      undefined,
      [undefined, 'cli-key'],
    ],
    [{ apiKey: 'config-key' }, 'config-key', undefined],
  ] as const)(
    'applies provider credential masks before starting Codex with %j',
    async (config, key, cliKeys) => {
      const env = await cliState.withEnv(suite, () =>
        check(new Provider({ env: masks, config }), key, cliKeys),
      );
      expect(env.HOME).toBe(process.env.HOME);
      checkPath(env, (process.env[pathKey] ?? process.env.PATH)!);
    },
  );

  it.each([
    [{ inherit_process_env: true }, undefined, undefined],
    [{ cli_env: { OPENAI_API_KEY: 'cli-key' } }, undefined, ['cli-key', undefined]],
    [{ apiKey: 'explicit-key' }, 'explicit-key', undefined],
  ] as const)(
    'sends only explicit credentials to Bedrock with %j',
    async (overrides, key, cliKeys) => {
      const config = { model: 'openai.gpt-5.5', model_provider: 'amazon-bedrock', ...overrides };
      await check(new Provider({ config }), key, cliKeys);
    },
  );

  it.each([false, true])(
    'honors inherit_process_env=%s for file defaults',
    async (inherit_process_env) => {
      const config = {
        inherit_process_env,
        cli_env: { PROMPTFOO_EXPLICIT: 'explicit', CUSTOM_NUMBER: 30, CUSTOM_BOOLEAN: false },
      };
      const env = await cliState.withEnvFileOverrides(
        { [pathKey]: 'file-path', PROMPTFOO_FILE_ONLY: 'file', PROMPTFOO_EXPLICIT: 'file' },
        () => check(new Provider({ config }), 'host-openai'),
      );
      checkPath(env, 'file-path');
      expect(env.PROMPTFOO_FILE_ONLY).toBe(inherit_process_env ? 'file' : undefined);
      expect(env).toMatchObject({
        PROMPTFOO_EXPLICIT: 'explicit',
        CUSTOM_NUMBER: '30',
        CUSTOM_BOOLEAN: 'false',
      });
    },
  );

  it('tells capture hooks in the Codex settings that it is a judge of `online watch`', async () => {
    mockProcessEnv({ PROMPTFOO_ONLINE_GRADING: 'true', PROMPTFOO_UNRELATED: 'x' });
    const env = await check(new Provider(), 'host-openai');
    expect(env.PROMPTFOO_ONLINE_GRADING).toBe('true');
    expect(env.PROMPTFOO_UNRELATED).toBeUndefined();
  });

  it('allows the independent process alias when only the OpenAI key is masked', async () => {
    await check(new Provider({ env: { OPENAI_API_KEY: '' } }), 'host-codex');
  });

  it('uses the current invocation for a retained provider', async () => {
    const provider = new Provider();
    await cliState.withEnv({ CODEX_API_KEY: 'first-codex' }, () => check(provider, 'first-codex'));
    await cliState.withEnv(masks, () => check(provider));
    await cliState.withEnvFileOverrides({ CODEX_API_KEY: 'file-codex' }, () =>
      cliState.withEnv(undefined, () => check(provider, 'file-codex')),
    );
    await check(provider, 'host-openai');
  });

  it.each(routes.flatMap((route) => ['openai:' + route, 'openai:' + route + ':gpt-5.4']))(
    'selects the scoped credential without merging endpoint aliases for %s',
    async (route) => {
      const env = {
        CODEX_API_KEY: 'provider-codex',
        OPENAI_BASE_URL: 'https://provider.example.invalid',
      };
      const provider = await loadApiProvider(route, { env: suite, options: { env } });
      await cliState.withEnv(suite, () => check(provider, 'provider-codex'));
      expect(provider).toHaveProperty('env.OPENAI_API_HOST', suite.OPENAI_API_HOST);
      expect(provider).toHaveProperty('env.OPENAI_BASE_URL', env.OPENAI_BASE_URL);
    },
  );
});
