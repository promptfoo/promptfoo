import fs from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { clearCjsModuleCache, importModule } from '../../../src/esm';
import { getLogLevel, globalLogCallback, setLogCallback, setLogLevel } from '../../../src/logger';
import { loadDefaultConfig } from '../../../src/util/config/default';
import { readConfig } from '../../../src/util/config/load';
import { createDeferred, createTempDir, removeTempDir } from '../utils';

describe('default config discovery', () => {
  let directory: string;
  const absent = { defaultConfig: {}, defaultConfigPath: undefined };
  beforeEach(() => {
    directory = createTempDir("promptfoo-O'Brien-");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    removeTempDir(directory);
  });

  function captureLogs(level: 'error' | 'debug') {
    const callback = globalLogCallback;
    const previous = getLogLevel();
    onTestFinished(() => {
      setLogCallback(callback);
      setLogLevel(previous);
    });
    const messages: string[] = [];
    setLogCallback((message) => messages.push(message));
    setLogLevel(level);
    return messages;
  }

  it('rediscovers declarative configs and edits in cwd priority order', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(directory);
    const file = (ext: string) => path.join(directory, 'promptfooconfig.' + ext);
    const initial = (ext: string) => ({ description: ext, prompts: ['Hello'] });
    const logs = captureLogs('debug');
    expect(await loadDefaultConfig()).toEqual(absent);
    expect(logs).toEqual([]);
    const priority = ['yaml', 'yml', 'json'];
    for (const ext of priority) {
      await fs.writeFile(file(ext), JSON.stringify(initial(ext)));
    }
    await fs.writeFile(file('cjs'), "throw new Error('should not execute');");
    for (const ext of priority) {
      const { defaultConfig, defaultConfigPath } = await loadDefaultConfig();
      expect(defaultConfigPath).toBe(file(ext));
      expect(defaultConfig).toMatchObject(initial(ext));
      defaultConfig.description = 'caller edit';
      (defaultConfig.prompts as string[]).push('injected');
      expect((await loadDefaultConfig()).defaultConfig).toMatchObject(initial(ext));

      const edited = ext === 'json' ? '{"description":"updated"}' : 'description: updated';
      await fs.writeFile(file(ext), edited);
      expect((await loadDefaultConfig()).defaultConfig.description).toBe('updated');
      await fs.unlink(file(ext));
    }
    await fs.unlink(file('cjs'));
    expect(await loadDefaultConfig()).toEqual(absent);
  });

  it('resolves edits under other names and directories independently', async () => {
    const nested = path.join(directory, 'nested');
    await fs.mkdir(nested);
    const files = [
      path.join(directory, 'promptfooconfig.yaml'),
      path.join(directory, 'redteam.yaml'),
      path.join(nested, 'promptfooconfig.yaml'),
    ];
    vi.spyOn(process, 'cwd').mockReturnValue(directory);
    const read = () =>
      Promise.all([
        loadDefaultConfig(directory),
        loadDefaultConfig(undefined, 'redteam'),
        loadDefaultConfig(nested),
      ]);
    for (const file of files) {
      await fs.writeFile(file, 'description: original');
    }
    expect((await read()).map((r) => r.defaultConfigPath)).toEqual(files);
    await fs.writeFile(files[1], 'description: named');
    await fs.writeFile(files[2], 'description: nested');
    expect((await read()).map((r) => r.defaultConfig.description)).toEqual([
      'original',
      'named',
      'nested',
    ]);
  });

  it.each([
    ['cjs', 'module.exports ='],
    ['js', 'export default'],
    ['js', 'module.exports ='],
    ['mjs', 'export default'],
  ])('caches .%s (%s) modules across edits and rediscovers after deletion', async (ext, syntax) => {
    await fs.writeFile(path.join(directory, 'package.json'), '{"type":"module"}');
    const configPath = path.join(directory, `promptfooconfig.${ext}`);
    const fallback = path.join(directory, 'promptfooconfig.ts');
    const write = (value: string) =>
      fs.writeFile(configPath, `${syntax} { description: '${value}' };`);
    await fs.writeFile(fallback, "export default { description: 'fallback' };");
    await write('first');
    const logs = captureLogs('debug');
    expect((await loadDefaultConfig(directory)).defaultConfig.description).toBe('first');
    expect(logs.join('\n')).not.toMatch(/ERR_MODULE_NOT_FOUND|Cannot find module|\n\s+at /);
    await write('edited');
    expect((await loadDefaultConfig(directory)).defaultConfig.description).toBe('first');
    await fs.unlink(configPath);
    expect(await loadDefaultConfig(directory)).toEqual({
      defaultConfig: { description: 'fallback', prompts: ['{{prompt}}'] },
      defaultConfigPath: fallback,
    });
    await fs.unlink(fallback);
    expect(await loadDefaultConfig(directory)).toEqual(absent);
  });

  it.each(['cts', 'mts'])('discovers an explicit .%s TypeScript module', async (ext) => {
    const file = path.join(directory, `promptfooconfig.${ext}`);
    await fs.writeFile(
      file,
      ext === 'cts'
        ? "module.exports = { description: 'typed' };"
        : "const description: string = 'typed'; export default { description };",
    );
    expect(await loadDefaultConfig(directory)).toEqual({
      defaultConfig: { description: 'typed', prompts: ['{{prompt}}'] },
      defaultConfigPath: file,
    });
  });

  it.each([
    [
      'missing package',
      'debug',
      "import 'promptfoo-not-a-real-package';",
      { code: 'ERR_MODULE_NOT_FOUND' },
    ],
    [
      'missing dependency',
      'error',
      "import './missing-dependency.mjs';",
      { code: 'ERR_MODULE_NOT_FOUND' },
    ],
    [
      'invalid syntax',
      'error',
      'export default {;',
      { message: expect.stringMatching(/syntax|Unexpected token/i) },
    ],
    [
      'runtime failure',
      'debug',
      "throw new Error('config initialization failed');",
      { message: 'config initialization failed' },
    ],
  ] as const)('reports a present config’s %s at %s level', async (_, level, source, error) => {
    const logs = captureLogs(level);
    await fs.writeFile(path.join(directory, 'promptfooconfig.mjs'), source);
    const discovery = loadDefaultConfig(directory);
    await expect(discovery).rejects.toMatchObject(error);
    const failure = await discovery.catch((err) => err);
    expect(logs.join('\n')).toContain(failure.message);
    if (level === 'debug') {
      expect(logs.join('\n')).toContain(failure.stack);
    }
  });

  describe('CommonJS .js in an ESM package', () => {
    let root: string;
    beforeEach(async () => {
      // node_modules lets Node interpret the package's type without Vite's CJS transform.
      root = path.join(directory, 'node_modules/project');
      await fs.mkdir(root, { recursive: true });
      await fs.writeFile(path.join(root, 'package.json'), '{"type":"module"}');
    });
    afterEach(() => {
      clearCjsModuleCache();
      vi.unstubAllGlobals();
    });
    async function config(name: string, expression: string) {
      const file = path.join(root, name + '.js');
      await fs.writeFile(file, 'module.exports = ' + expression);
      return file;
    }
    const load = async (name: string) =>
      (await loadDefaultConfig(root, name)).defaultConfig.description;

    it('initializes the discovered config once until watch invalidation, with explicit reads kept fresh', async () => {
      const file = await config(
        'settings',
        `(() => {
        require('node:fs').appendFileSync(__dirname + '/runs', 'x');
        return {description:'first'};
      })()`,
      );
      expect(await Promise.all([load('settings'), load('settings')])).toEqual(['first', 'first']);
      expect(await fs.readFile(path.join(root, 'runs'), 'utf8')).toBe('x');
      await config('settings', '{description:"edited"}');
      expect((await readConfig(file)).description).toBe('edited');
      expect(await load('settings')).toBe('first');
      clearCjsModuleCache();
      expect(await load('settings')).toBe('edited');
    });

    it('shares a pending thenable and resolves its named export', async () => {
      const file = await config(
        'thenable',
        '{then(resolve){setImmediate(() => resolve({description:"ready", value:{}}))}}',
      );
      const read = (name?: string) => importModule(file, name, { cacheCjsFallback: true });
      const [a, b, named] = await Promise.all([read(), read(), read('value')]);
      expect(a.value).toEqual({});
      expect(b).toBe(a);
      expect(named).toBe(a.value);
      expect(await load('thenable')).toBe('ready');
    });

    it.each([
      ['synchronous failure', '(() => {throw new Error("init failed")})()', 'init failed'],
      ['rejected promise', 'Promise.reject(new Error("init failed"))', 'init failed'],
      [
        'invalid config',
        'Promise.resolve({commandLineOptions:{filterSampleSeed:"bad"}})',
        'filterSampleSeed',
      ],
    ])('retries a repaired %s and retains a healthy sibling', async (_, expression, error) => {
      await config('sibling', '{description:"stable"}');
      expect(await load('sibling')).toBe('stable');
      await config('sibling', '{description:"edited"}');
      await config('broken', expression);
      await expect(load('broken')).rejects.toThrow(error);
      await config('broken', '{description:"repaired"}');
      expect(await load('broken')).toBe('repaired');
      expect(await load('sibling')).toBe('stable');
    });

    it.each([
      ['success', { description: 'old' }, { value: 'old' }],
      ['rejection', new Error('late failure'), { error: 'late failure' }],
      [
        'invalid config',
        { commandLineOptions: { filterSampleSeed: 'bad' } },
        { error: expect.stringContaining('filterSampleSeed') },
      ],
    ] as const)(
      'retains the newer config after an older pending %s',
      async (_, outcome, expected) => {
        const started = createDeferred<void>();
        const old = createDeferred<unknown>();
        vi.stubGlobal('oldConfig', () => {
          started.resolve();
          return old.promise;
        });
        await config('pending', 'globalThis.oldConfig()');
        const initial = load('pending');
        await Promise.race([started.promise, initial]);
        clearCjsModuleCache();
        await config('pending', '{description:"new"}');
        expect(await load('pending')).toBe('new');
        await config('pending', '{description:"unexpected reload"}');
        if (outcome instanceof Error) {
          old.reject(outcome);
        } else {
          old.resolve(outcome);
        }
        expect(
          await initial.then(
            (value) => ({ value }),
            (err) => ({ error: err.message }),
          ),
        ).toEqual(expected);
        expect(await load('pending')).toBe('new');
      },
    );
  });
});
