import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getPrompt } from '../../src/integrations/langfuse';
import { loadApiProvider } from '../../src/providers';
import { createMcpServerOptions } from '../factories/literalFixtures';
import { createTempDir, removeTempDir } from '../util/utils';
import type { BaseService } from 'ibm-cloud-sdk-core/index.js';

import type { WatsonXProvider } from '../../src/providers/watsonx';

const watson = '@ibm-cloud/watsonx-ai';
const core = 'ibm-cloud-sdk-core';
const watsonPair = '@ibm-cloud/watsonx-ai@^1.7.16 ibm-cloud-sdk-core@5.6.2';
const mcp = '@modelcontextprotocol/sdk';
const packages = ['@langfuse/client', '@openai/agents', '@slack/web-api', watson, core, mcp];
let directory: string;
let removeOnImport: string | undefined;

vi.mock('../../src/esm', async (original) => ({
  ...(await original<typeof import('../../src/esm')>()),
  getDirectory: () => directory,
}));

beforeEach(() => {
  vi.resetModules();
  directory = realpathSync(createTempDir());
  removeOnImport = undefined;
  const root = pathToFileURL(directory + '/').href;
  // Vitest resolves external SDKs to absolute development paths. Let Node import
  // them from the installation inspected by preflight. Its entries can in turn
  // re-export the development SDK or reproduce a failing module.
  const hook = registerHooks({
    resolve(specifier, context, next) {
      const path = specifier.replaceAll('\\', '/');
      const name = packages.find((pkg) => path.includes('/node_modules/' + pkg + '/'));
      if (!name || !context.conditions.includes('import') || context.parentURL?.startsWith(root)) {
        return next(specifier, context);
      }
      if (name === removeOnImport) {
        rmSync(join(directory, 'node_modules', name), { recursive: true, force: true });
      }
      return next(name, { ...context, parentURL: root + 'app.mjs' });
    },
  });
  onTestFinished(() => hook.deregister());
});

afterEach(() => {
  vi.restoreAllMocks().unstubAllEnvs().unstubAllGlobals();
  removeTempDir(directory);
});

function install(
  name: string,
  version: string | undefined,
  { root = directory, source = `export * from ${JSON.stringify(import.meta.resolve(name))};` } = {},
) {
  const dir = join(root, 'node_modules', name);
  mkdirSync(join(dir, 'dist'), { recursive: true });
  const exports = './dist/index.mjs';
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version, exports }));
  writeFileSync(join(dir, 'dist/package.json'), '{"type":"module"}');
  writeFileSync(
    join(dir, 'dist/index.mjs'),
    `import fs from 'node:fs';
     fs.writeFileSync(new URL('../loaded', import.meta.url), '');
     ${source}`,
  );
  return dir;
}

// WatsonX can resolve a nested CommonJS core SDK with a legacy main entry.
function installNestedCore(sdk: string, version: string | undefined) {
  const dir = join(sdk, 'node_modules', core);
  mkdirSync(dir, { recursive: true });
  const payload = { name: core, version, main: 'index.cjs' };
  writeFileSync(join(dir, 'package.json'), JSON.stringify(payload));
  writeFileSync(join(dir, 'index.cjs'), 'module.exports = {};');
}

async function authenticate() {
  const options = { config: { apiBearerToken: 'token' } };
  const provider = (await loadApiProvider('watsonx:model', { options })) as WatsonXProvider;
  const client = await provider.getClient();
  const request = { headers: {} };
  await (client as typeof client & BaseService).getAuthenticator().authenticate(request);
  return request.headers;
}

describe.each([
  {
    name: '@langfuse/client',
    activate: () => {
      vi.stubEnv('LANGFUSE_PUBLIC_KEY', directory).stubEnv('LANGFUSE_SECRET_KEY', 'secret');
      vi.stubGlobal('fetch', async () => Response.json({ type: 'text', prompt: 'Hi {{name}}' }));
      return getPrompt('welcome', { name: 'Ada' }, 'text');
    },
    result: 'Hi Ada',
    hint: '@langfuse/client@^6.0.0',
    required: '@langfuse/client ^5.11.1 || ^6.0.0',
    accepted: ['5.11.1', '5.12.0', '6.0.0', '6.1.0'],
    rejected: ['5.11.0', '6.0.0-beta.1', '7.0.0'],
  },
  {
    name: '@openai/agents',
    activate: async () => (await loadApiProvider('openai:agents:assistant')).id(),
    result: 'openai:agents:assistant',
    required: '@openai/agents ^0.14.1 || >=0.21.0 <0.26.0',
    hint: '@openai/agents@^0.21.0',
    accepted: ['0.14.1', '0.14.123', '0.21.0', '0.22.0', '0.23.0', '0.23.1', '0.24.0', '0.25.0'],
    rejected: ['0.11.8', '0.14.0', '0.15.0', '0.18.0', '0.25.0-beta.1', '0.26.0'],
  },
  {
    name: '@slack/web-api',
    activate: async () =>
      (await loadApiProvider('slack:C123', { options: { config: { token: 'key' } } })).id(),
    result: 'slack',
    required: '@slack/web-api@^8.1.1',
    accepted: ['8.1.1', '8.2.0'],
    rejected: ['7.13.0', '8.1.0', '9.0.0'],
  },
  {
    name: watson,
    activate: authenticate,
    result: { Authorization: 'Bearer token' },
    hint: watsonPair,
    required: '@ibm-cloud/watsonx-ai@^1.7.16',
    accepted: ['1.7.16', '1.8.0'],
    rejected: ['1.7.15', '2.0.0'],
  },
  {
    name: core,
    activate: authenticate,
    result: { Authorization: 'Bearer token' },
    hint: watsonPair,
    required: 'ibm-cloud-sdk-core@5.6.2',
    accepted: ['5.6.2'],
    rejected: ['5.6.1', '5.6.3'],
  },
])('$name', ({ name, activate, result, required, hint = required, accepted, rejected }) => {
  beforeEach(() => {
    if (name === watson) {
      install(core, '5.6.2');
    }
    if (name === core) {
      install(watson, '1.7.16');
    }
  });

  it('gives local and global co-install commands when absent', async () => {
    const call = activate();
    await expect(call).rejects.toThrow(name + ' package is required');
    for (const command of ['npm install', 'npm install -g']) {
      const pin = hint === watsonPair ? `\n${command} --save-exact ibm-cloud-sdk-core@5.6.2` : '';
      await expect(call).rejects.toThrow(`${command} promptfoo ${hint}${pin}`);
    }
    await expect(call).rejects.toThrow('pnpm, Yarn or Bun');
  });

  it.each([...rejected, undefined, 'invalid'])(
    'rejects version %s before loading',
    async (version) => {
      const sdk = install(name, version);
      await expect(activate()).rejects.toThrow(`${required} (found ${version ?? 'unknown'})`);
      expect(existsSync(join(sdk, 'loaded'))).toBe(false);
    },
  );

  it.each(accepted)(
    'loads version %s with hidden metadata despite an incompatible cwd package',
    async (version) => {
      const sdk = install(name, version);
      const root = join(directory, 'project');
      install(name, rejected[0], { root });
      if (name === watson) {
        installNestedCore(sdk, '5.6.2');
        install(core, '5.6.3', { root });
      }
      vi.spyOn(process, 'cwd').mockReturnValue(root);
      expect(await activate()).toEqual(result);
      expect(existsSync(join(sdk, 'loaded'))).toBe(true);
    },
  );

  it('reports malformed package metadata', async () => {
    const sdk = install(name, accepted[0]);
    writeFileSync(join(sdk, 'dist/package.json'), '{');
    await expect(activate()).rejects.toThrow(SyntaxError);
  });

  it('explains co-installation if the SDK disappears during loading', async () => {
    install(name, accepted[0]);
    removeOnImport = name;
    await expect(activate()).rejects.toThrow('npm install promptfoo ' + hint);
  });

  const child = name === '@langfuse/client' ? '@langfuse/core' : 'sdk-child';
  it.each([
    ['ERR_MODULE_NOT_FOUND', `import '${child}';`],
    [
      'MODULE_NOT_FOUND',
      `import { createRequire } from 'node:module'; createRequire(import.meta.url)('${child}');`,
    ],
  ])('reports %s from a missing transitive dependency', async (code, source) => {
    install(name, accepted[0], { source });
    await expect(activate()).rejects.toMatchObject({
      code,
      message: expect.stringContaining(`'${child}'`),
    });
  });

  it('preserves SDK initialization errors', async () => {
    const message = name + ' failed during initialization';
    install(name, accepted[0], { source: `throw new Error('${message}');` });
    await expect(activate()).rejects.toThrow(message);
  });
});

const versions = ['5.6.3', undefined];
it.each(versions)('rejects nested WatsonX core %s despite a safe root', async (version) => {
  install(core, '5.6.2');
  const sdk = install(watson, '1.7.16');
  installNestedCore(sdk, version);
  await expect(authenticate()).rejects.toThrow(
    `requires ibm-cloud-sdk-core@5.6.2 (found ${version ?? 'unknown'})`,
  );
  expect(existsSync(join(sdk, 'loaded'))).toBe(false);
});

it.each([
  { name: 'other-package', version: '8.1.1' },
  { name: '@slack/web-api', version: 123 },
])('rejects unusable SDK metadata %j', async (manifest) => {
  const sdk = install('@slack/web-api', '8.1.1');
  const exports = './dist/index.mjs';
  writeFileSync(join(sdk, 'package.json'), JSON.stringify({ ...manifest, exports }));
  const expectedError = 'requires @slack/web-api@^8.1.1 (found unknown)';
  await expect(loadApiProvider('slack:C123')).rejects.toThrow(expectedError);
});

it('imports the public API and runs an ordinary provider without the Agents SDK', async () => {
  const api = await import('../../src/index');
  const echo = await api.loadApiProvider('echo');
  expect((await echo.callApi('hello')).output).toBe('hello');
  const expectedError = 'npm install promptfoo @openai/agents@^0.21.0';
  await expect(api.loadApiProvider('openai:agents:default-agent')).rejects.toThrow(expectedError);
});

const loadMcp = () =>
  loadApiProvider('mcp', { options: { config: createMcpServerOptions('node', 'server.js') } });
const lookup = '{"tool":"lookup_user"}';
const mcpInstall = 'npm install ' + mcp;

it('reports a missing SDK to the MCP caller after eager initialization', async () => {
  const sdk = install(mcp, '1.0.0', { source: '' });
  removeOnImport = mcp;
  const unhandled = vi.fn();
  process.once('unhandledRejection', unhandled);
  onTestFinished(() => {
    process.off('unhandledRejection', unhandled);
  });
  const provider = await loadMcp();
  await vi.waitFor(() => expect(existsSync(sdk)).toBe(false));
  await setImmediate();
  const { error } = await provider.callApi(lookup);
  const expected = 'The @modelcontextprotocol/sdk package is required for MCP provider support.';
  expect(error).toContain(expected);
  expect(error).toContain(mcpInstall);
  expect(unhandled).not.toHaveBeenCalled();
});

it.each([
  ["Cannot find module '@modelcontextprotocol/sdk/client/index.js'", 'MODULE_NOT_FOUND', true],
  ["Cannot find package '@modelcontextprotocol/sdk-extra'", 'ERR_MODULE_NOT_FOUND', false],
  ['Cannot find package @modelcontextprotocol/sdk', undefined, true],
  ['Cannot find package @promptfoo/unrelated', undefined, false],
  ['Missing optional dependency @modelcontextprotocol/sdk', 'MODULE_NOT_FOUND', true],
  ['Missing optional dependency @modelcontextprotocol/sdk', 'ERR_MODULE_NOT_FOUND', true],
])('explains the original MCP loader error %s (%s)', async (message, code, missing) => {
  install(mcp, '1.0.0', {
    source: `throw Object.assign(new Error(${JSON.stringify(message)}), ${JSON.stringify({ code })});`,
  });
  const provider = await loadMcp();
  expect((await provider.callApi(lookup)).error).toContain(missing ? mcpInstall : message);
});
