import { access, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { withCacheEnabled, withCacheNamespace } from '../../../src/cache';
import cliState from '../../../src/cliState';
import { loadApiProvider } from '../../../src/providers';
import telemetry from '../../../src/telemetry';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';
import { mockHttp } from '../mockHttp';

import type { GoogleProviderConfig } from '../../../src/providers/google/types';
import type { ApiProvider } from '../../../src/types';

const functionCall = { functionCall: { name: 'get_weather', args: { location: 'Boston' } } };
const callbacks = { get_weather: 'file://callbacks.mjs:getWeather' };
const tools: GoogleProviderConfig['tools'] = [
  {
    functionDeclarations: [
      {
        name: 'get_weather',
        parameters: { type: 'OBJECT', properties: { location: { type: 'STRING' } } },
      },
    ],
  },
];

describe('Google callback file ownership through the public loader', () => {
  const http = mockHttp('GOOGLE_');
  let root: string;
  let providerDir: string;
  let promptDir: string;
  let contextDir: string;
  beforeEach(async () => {
    const { basePath, config } = cliState;
    cliState.basePath = undefined;
    cliState.config = undefined;
    onTestFinished(() => {
      cliState.basePath = basePath;
      cliState.config = config;
    });
    onTestFinished(
      mockProcessEnv(
        { PROMPTFOO_DISABLE_CALLBACK_PATH_GUARD: undefined },
        { clearPrefixes: ['VERTEX_', 'GEMINI_', 'PALM_'] },
      ),
    );
    root = createTempDir();
    onTestFinished(() => removeTempDir(root));
    [providerDir, promptDir, contextDir] = ['provider', 'prompt', 'context'].map((name) =>
      path.join(root, name),
    );
    for (const directory of [providerDir, promptDir, contextDir]) {
      await mkdir(directory);
      await writeFile(
        path.join(directory, 'callbacks.mjs'),
        `let calls = 0;
export function getWeather(args) {
  return '${path.basename(directory)}:' + JSON.parse(args).location + ':' + ++calls;
}
`,
      );
    }
    const record = vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    onTestFinished(() => {
      record.mockRestore();
    });
    useResponseForm('native');
  });

  function call(
    provider: ApiProvider,
    config?: Partial<GoogleProviderConfig>,
    cacheEnabled = false,
  ) {
    return withCacheNamespace(cacheEnabled ? root : undefined, () =>
      withCacheEnabled(cacheEnabled, () =>
        provider.callApi('Weather in Boston', {
          vars: {},
          prompt: { raw: 'Weather in Boston', label: 'weather', config },
        }),
      ),
    );
  }

  function useResponseForm(form: string) {
    const parts =
      form === 'native'
        ? [functionCall]
        : [{ text: JSON.stringify(form === 'JSON array' ? [functionCall] : functionCall) }];
    http.mockImplementation(async () => Response.json({ candidates: [{ content: { parts } }] }));
  }

  async function expectRequest(route: string) {
    const [request] = http.mock.lastCall!;
    expect(request.url).toContain('models/gemini-2.5-pro:');
    expect(new URL(request.url).hostname).toBe(
      route === 'google' ? 'generativelanguage.googleapis.com' : 'aiplatform.googleapis.com',
    );
    expect(request.headers.get('x-goog-api-key')).toBe('test-callback-key');
    const body = await request.json();
    expect(body.tools).toEqual(tools);
    expect(body).not.toHaveProperty('functionToolCallbacks');
    expect(body).not.toHaveProperty('basePath');
  }

  describe.each(['google', 'vertex'])('%s', (route) => {
    function load(config: Partial<GoogleProviderConfig> = {}, basePath?: string) {
      return loadApiProvider(`${route}:gemini-2.5-pro`, {
        basePath,
        options: {
          config: {
            apiKey: 'test-callback-key',
            ...(route === 'vertex' && { expressMode: true, region: 'global' }),
            tools,
            functionToolCallbacks: callbacks,
            ...config,
          },
        },
      });
    }

    it('loads a real named callback relative to the loader context', async () => {
      const provider = await load({}, contextDir);
      expect((await call(provider)).output).toBe('context:Boston:1');
      expect(cliState.basePath).toBeUndefined();
      await expectRequest(route);
    });

    it('uses the provider directory under competing loader, global and prompt paths', async () => {
      cliState.basePath = promptDir;
      const provider = await load({ basePath: providerDir }, contextDir);
      expect((await call(provider)).output).toBe('provider:Boston:1');
      expect((await call(provider, { basePath: promptDir })).output).toBe('provider:Boston:2');
      expect((await call(provider, { functionToolCallbacks: callbacks })).output).toBe(
        'provider:Boston:3',
      );
    });

    it.each(['native', 'JSON object', 'JSON array'])(
      'replays cached %s with the current callback mapping and owning directory',
      async (form) => {
        useResponseForm(form);
        const provider = await load({ basePath: providerDir });
        const first = await call(provider, undefined, true);
        expect(first.output).toBe('provider:Boston:1');
        expect(first.cached).not.toBe(true);

        const prompt = { basePath: promptDir, functionToolCallbacks: callbacks };
        expect(await call(provider, prompt, true)).toMatchObject({
          output: 'prompt:Boston:1',
          cached: true,
        });
        expect((await call(provider, prompt, true)).output).toBe('prompt:Boston:2');

        const unconfigured = await call(provider, { functionToolCallbacks: {} }, true);
        const original =
          form === 'native'
            ? [functionCall]
            : JSON.stringify(form === 'JSON array' ? [functionCall] : functionCall);
        expect(unconfigured.output).toEqual(original);
        expect(unconfigured.cached).toBe(true);

        const replacement = vi.fn(
          async (args: string) => `replacement:${JSON.parse(args).location}`,
        );
        const replaced = await call(
          provider,
          { functionToolCallbacks: { get_weather: replacement } },
          true,
        );
        expect(replaced.output).toBe('replacement:Boston');
        expect(replaced.cached).toBe(true);
        expect(replacement).toHaveBeenCalledExactlyOnceWith('{"location":"Boston"}');

        const fromProvider = await call(provider, undefined, true);
        expect(fromProvider.output).toBe('provider:Boston:2');
        expect(fromProvider.cached).toBe(true);
        expect(http).toHaveBeenCalledTimes(1);
        await expectRequest(route);
      },
    );

    it('retains global fallback and distinguishes a change of fallback directory', async () => {
      const provider = await load();
      cliState.basePath = contextDir;
      expect((await call(provider, { basePath: promptDir })).output).toBe('context:Boston:1');
      cliState.basePath = promptDir;
      expect((await call(provider)).output).toBe('prompt:Boston:1');
    });

    it('retains cwd fallback when no owning or global directory is configured', async () => {
      const provider = await load();
      const previousCwd = process.cwd();
      try {
        process.chdir(contextDir);
        expect((await call(provider)).output).toBe('context:Boston:1');
      } finally {
        process.chdir(previousCwd);
      }
    });

    it('replaces callbacks per prompt and rejects an empty replacement without reusing the old function', async () => {
      const callback = vi.fn(async (args: string) => `function:${JSON.parse(args).location}`);
      const provider = await load({ basePath: providerDir });
      const initial = await call(provider, {
        basePath: promptDir,
        functionToolCallbacks: { get_weather: callback },
      });
      expect(initial.output).toBe('function:Boston');
      const replacement = vi.fn(async () => 'replaced');
      expect(
        (await call(provider, { functionToolCallbacks: { get_weather: replacement } })).output,
      ).toBe('replaced');
      const empty = await call(provider, { functionToolCallbacks: { get_weather: '' } });
      expect(empty.error).toContain('get_weather');
      expect((await call(provider, { functionToolCallbacks: {} })).output).toEqual([functionCall]);
      expect(callback).toHaveBeenCalledExactlyOnceWith('{"location":"Boston"}');
      expect(replacement).toHaveBeenCalledExactlyOnceWith('{"location":"Boston"}');
    });

    it('reports a missing named export without invoking the default callback', async () => {
      const marker = path.join(root, 'default-invoked');
      await writeFile(
        path.join(providerDir, 'default.mjs'),
        `import { writeFileSync } from 'node:fs';
export default () => writeFileSync(${JSON.stringify(marker)}, 'called');
`,
      );
      const provider = await load({
        basePath: providerDir,
        functionToolCallbacks: { get_weather: 'file://default.mjs:missing' },
      });
      const response = await call(provider);
      expect(response.output).toBeUndefined();
      expect(response.error).toContain(
        "Function callback 'get_weather' failed after 0 completed callback(s)",
      );
      expect(response.error).toContain('file://default.mjs:missing');
      expect(response.error).toContain("must export a named function 'missing'");
      await expect(access(marker)).rejects.toMatchObject({ code: 'ENOENT' });
      await call(provider, { functionToolCallbacks: { get_weather: 'file://default.mjs' } });
      await access(marker);
    });

    it('keeps the path guard when the owning directory is explicit', async () => {
      const provider = await load({
        basePath: providerDir,
        functionToolCallbacks: { get_weather: 'file://../prompt/callbacks.mjs:getWeather' },
      });
      const response = await call(provider);
      expect(response.output).toBeUndefined();
      expect(response.error).toContain(
        "Function callback 'get_weather' failed after 0 completed callback(s)",
      );
      expect(response.error).toContain('Path traversal rejected');
      expect(
        (await call(provider, { basePath: promptDir, functionToolCallbacks: callbacks })).output,
      ).toBe('prompt:Boston:1');
    });
  });
});
