import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getCache, isCacheEnabled } from '../../src/cache';
import cliState from '../../src/cliState';
import { winstonLogger } from '../../src/logger';
import { loadApiProvider } from '../../src/providers';
import {
  getFileHashes,
  parseScriptParts,
  ScriptCompletionProvider,
} from '../../src/providers/scriptCompletion';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

vi.mock('../../src/cache', async (original) => ({
  ...(await original<typeof import('../../src/cache')>()),
  getCache: vi.fn(),
  isCacheEnabled: vi.fn(),
}));
let dir: string;
let file: string;
let script: string;
const prompt = '你好 "$HOME" ; prompt';
const write = (source: string) => fs.writeFileSync(file, source);
function enableCache() {
  const cache = new Map<string, string>();
  vi.mocked(getCache).mockResolvedValue(cache as never);
  vi.mocked(isCacheEnabled).mockReturnValue(true);
  return cache;
}
beforeEach(() => {
  dir = createTempDir('exec-provider-');
  file = path.join(dir, 'script space.cjs');
  script = 'node "' + file + '"';
});
afterEach(() => {
  vi.resetAllMocks();
  removeTempDir(dir);
});

it('loads exec: and sends quoted arguments, prompt, provider config and row data to a child that waits for stdin EOF', async () => {
  write(`
  const guard = setTimeout(() => { console.error('no stdin EOF'); process.exit(1); }, 1200);
  process.stdin.resume();
  process.stdin.on('end', () => {
    clearTimeout(guard);
    const [first,second,prompt,options,context]=process.argv.slice(2);
    console.log(JSON.stringify({first,second,prompt,config:JSON.parse(options).config,vars:JSON.parse(context).vars,cwd:process.cwd()}));
  });
 `);
  const target = await loadApiProvider(`exec:${script} "has 'spaces'" 'another arg'`, {
    basePath: dir,
    options: { config: { model: 'selected' } },
  });
  const vars = { user: 'alice' };
  const res = await target.callApi(prompt, { vars, prompt: { raw: 'source', label: 'row' } });
  expect(JSON.parse(res.output)).toMatchObject({
    first: "has 'spaces'",
    second: 'another arg',
    prompt,
    config: { model: 'selected' },
    vars,
    cwd: fs.realpathSync(dir),
  });
});

it('uses scoped environment values without mutating the host', async () => {
  const cache = enableCache();
  write('console.log(process.env.PROMPTFOO_REVIEW_ENV_PROBE)');
  const restore = mockProcessEnv({ PROMPTFOO_REVIEW_ENV_PROBE: 'host' });
  try {
    const target = new ScriptCompletionProvider(script);
    const run = (value: string) =>
      cliState.withEnvFileOverrides({ PROMPTFOO_REVIEW_ENV_PROBE: value }, () =>
        target.callApi('hello'),
      );
    expect(await Promise.all([run('one'), run('two')])).toEqual([
      { output: 'one' },
      { output: 'two' },
    ]);
    expect(cache.size).toBe(0);
    expect(process.env.PROMPTFOO_REVIEW_ENV_PROBE).toBe('host');
  } finally {
    restore();
  }
});

it('returns UTF-8 stdout without ANSI escapes, only treating stderr as fatal when stdout is empty', async () => {
  const target = new ScriptCompletionProvider(script);
  write("console.error('警告'); console.log('\\x1b[31m你好\\x1b[0m')");
  expect(await target.callApi(prompt)).toEqual({ output: '你好' });
  write("console.error('\\x1b[31m警告\\x1b[0m')");
  await expect(target.callApi(prompt)).rejects.toThrow(/^警告$/);
  write("console.log('partial');process.exitCode=2");
  await expect(target.callApi(prompt)).rejects.toMatchObject({ code: 2 });
});

it('reuses identical calls and invalidates cache after either script or file argument changes', async () => {
  enableCache();
  const data = path.join(dir, 'input.txt');
  fs.writeFileSync(data, 'one');
  const source = "console.log(require('fs').readFileSync(process.argv[2],'utf8'))";
  write(source);
  const target = new ScriptCompletionProvider(script + ' "' + data + '"');
  expect(target.id()).toBe('exec:' + script + ' "' + data + '"');
  expect(await target.callApi(prompt)).toEqual({ output: 'one' });
  expect(await target.callApi(prompt)).toEqual({ output: 'one', cached: true });
  fs.writeFileSync(data, 'two');
  expect(await target.callApi(prompt)).toEqual({ output: 'two' });
  write(source + ";console.log('changed')");
  expect(await target.callApi(prompt)).toEqual({ output: 'two\nchanged' });
});

it('skips caching a command with no hashable file', async () => {
  const cache = enableCache();
  const target = new ScriptCompletionProvider('node -e "console.log(process.pid)"');
  const first = await target.callApi(prompt);
  expect(first.output).toMatch(/^\d+$/);
  expect(cache.size).toBe(0);
});

it.each([
  // Plain commands tokenize as before
  ['node script.js', ['node', 'script.js']],
  ['python3 inference.py --model gpt-4 -v', ['python3', 'inference.py', '--model', 'gpt-4', '-v']],
  ['./run.sh --k=v', ['./run.sh', '--k=v']],
  // Whitespace
  ['node  a.js \t b\n c', ['node', 'a.js', 'b', 'c']],
  ['   node a.js   ', ['node', 'a.js']],
  ['', []],
  ['   ', []],
  // Quotes in the middle of a token join the token
  ['node a.js --name="John Smith"', ['node', 'a.js', '--name=John Smith']],
  ['node a.js --x=\'a b\' --y="c d"', ['node', 'a.js', '--x=a b', '--y=c d']],
  ['a"b c"d', ['ab cd']],
  ['"a b"\'c d\'', ['a bc d']],
  // Empty quotes are empty arguments
  ['node a.js "" b', ['node', 'a.js', '', 'b']],
  ["node a.js '' b", ['node', 'a.js', '', 'b']],
  ['node a.js --empty=""', ['node', 'a.js', '--empty=']],
  ["node a.js --empty=''", ['node', 'a.js', '--empty=']],
  ['node a.js ""', ['node', 'a.js', '']],
  // The other quote style is literal inside quotes
  ['"it\'s"', ["it's"]],
  ['\'say "hi"\'', ['say "hi"']],
  // Backslashes are always literal, so Windows paths work, even before a closing quote
  ['C:\\Users\\x\\script.py arg', ['C:\\Users\\x\\script.py', 'arg']],
  ['.\\script.js arg', ['.\\script.js', 'arg']],
  [
    '"C:\\Program Files\\node\\node.exe" "C:\\Users\\x y\\s.js"',
    ['C:\\Program Files\\node\\node.exe', 'C:\\Users\\x y\\s.js'],
  ],
  ["'C:\\Users\\x y\\s.js' a", ['C:\\Users\\x y\\s.js', 'a']],
  ['"\\\\server\\share\\run.bat" a', ['\\\\server\\share\\run.bat', 'a']],
  ['node a.js --out="C:\\out dir\\" next', ['node', 'a.js', '--out=C:\\out dir\\', 'next']],
  ['"C:\\dir\\" "D:\\x y\\"', ['C:\\dir\\', 'D:\\x y\\']],
  // A quote with no closing match is a literal character and does not swallow later arguments
  ["node a.js --name=O'Brien --verbose", ['node', 'a.js', "--name=O'Brien", '--verbose']],
  ['node a.js "b c', ['node', 'a.js', '"b', 'c']],
  ['node a.js "', ['node', 'a.js', '"']],
  ['node a.js "a b" "c', ['node', 'a.js', 'a b', '"c']],
])('parses %j', (input, expected) => {
  expect(parseScriptParts(input)).toEqual(expected);
});

it.each(['--fixture=', '-f'])('skips hashing a command with a file attached to %s', (option) => {
  write('');
  const data = path.join(dir, 'input file.txt');
  fs.writeFileSync(data, 'secret');
  expect(getFileHashes([file, data])).toHaveLength(2);
  expect(getFileHashes([file, option + data])).toEqual([]);
});

it('does not hash relative files from a different working directory', () => {
  expect(getFileHashes(['package.json'])).toHaveLength(1);
  expect(getFileHashes(['package.json'], dir)).toEqual([]);
});

it.each([
  [
    'provider env values',
    () =>
      new ScriptCompletionProvider(script, {
        config: {},
        env: { OPENAI_API_KEY: 'synthetic-fixture' },
      }),
  ],
  [
    'a separate credential argument',
    () => new ScriptCompletionProvider(`${script} --api-key "synthetic-fixture"`),
  ],
  [
    'a credential in provider options',
    () => new ScriptCompletionProvider(script, { config: { apiKey: 'synthetic-fixture' } }),
  ],
  [
    'a joined quoted file argument',
    () => new ScriptCompletionProvider(`${script} "${path.join(dir, 'credential')}".txt`),
  ],
])('skips file hashing and caching for %s', async (_case, create) => {
  const cache = enableCache();
  write("console.log('ok')");
  fs.writeFileSync(path.join(dir, 'credential.txt'), 'secret');
  expect(await create().callApi(prompt)).toEqual({ output: 'ok' });
  expect(cache.size).toBe(0);
  expect(getCache).not.toHaveBeenCalled();
});

it('respects cache bypass for both reads and writes', async () => {
  const cache = enableCache();
  write('console.log("fresh")');
  const target = new ScriptCompletionProvider(script);
  await target.callApi(prompt, { vars: {}, prompt: { label: '', raw: '' }, bustCache: true });
  expect(getCache).not.toHaveBeenCalled();
  expect(cache.size).toBe(0);
});

it('does not reuse output cached under the unversioned key', async () => {
  const cache = enableCache();
  write("console.log('fresh output')");
  const hashes = getFileHashes(parseScriptParts(script));
  expect(hashes).toHaveLength(1);
  const staleKey = `exec:${script}:${hashes.join(':')}:${prompt}:undefined`;
  cache.set(staleKey, JSON.stringify({ output: 'stale output' }));
  expect(await new ScriptCompletionProvider(script).callApi(prompt)).toEqual({
    output: 'fresh output',
  });
  expect([...cache.keys()].filter((key) => key !== staleKey)).toEqual([
    expect.stringMatching(/^exec:argv-v2:/),
  ]);
});

it('delivers shell-style quoted arguments, including empty ones, to the script intact', async () => {
  // The last three arguments are always prompt, options and context
  write('console.log(JSON.stringify(process.argv.slice(2, -3)))');
  const target = new ScriptCompletionProvider(
    `${script} --name="John Smith" "" --x='a b' --empty="" plain`,
  );
  expect(JSON.parse((await target.callApi(prompt)).output)).toEqual([
    '--name=John Smith',
    '',
    '--x=a b',
    '--empty=',
    'plain',
  ]);
});

it('does not replay a cached result after a quoted short-option file changes', async () => {
  const cache = enableCache();
  const rules = path.join(dir, 'rules.txt');
  fs.writeFileSync(rules, 'first');
  // Option `-f<file>` is an attached value; the last three arguments are prompt, options and context
  write(
    "const a = process.argv.slice(2, -3)[0]; console.log(require('fs').readFileSync(a.slice(2), 'utf8'))",
  );
  const target = new ScriptCompletionProvider(`${script} -f"${rules}"`);
  expect(await target.callApi(prompt)).toEqual({ output: 'first' });
  fs.writeFileSync(rules, 'second');
  expect(await target.callApi(prompt)).toEqual({ output: 'second' });
  expect(cache.size).toBe(0);
  expect(getCache).not.toHaveBeenCalled();
});

it.each([false, true])('preserves reused caller context (frozen: %s)', async (frozen) => {
  write('console.log(process.argv.at(-1))');
  const target = new ScriptCompletionProvider(script);
  const originalProvider = { id: () => 'original', callApi: vi.fn() };
  Object.assign(originalProvider, { self: originalProvider });
  const context = {
    prompt: { raw: 'hello', label: 'greeting' },
    vars: { name: 'Ada' },
    evaluationId: 'context-eval',
    getCache: vi.fn(),
    logger: winstonLogger,
    filters: { upper: (value: string) => value.toUpperCase() },
    originalProvider,
    test: { metadata: {} },
  };
  Object.assign(context.test.metadata, { context });
  const original = { ...context };
  if (frozen) {
    Object.freeze(context);
  }
  for (const turn of ['first turn', 'second turn']) {
    const result = await target.callApi(turn, context);
    expect(JSON.parse(result.output)).toEqual({
      prompt: context.prompt,
      vars: context.vars,
      evaluationId: context.evaluationId,
      test: { metadata: {} },
    });
    expect(Object.keys(context)).toEqual(Object.keys(original));
    for (const key of Object.keys(original) as (keyof typeof original)[]) {
      expect(context[key]).toBe(original[key]);
    }
  }
});

it('does not replay a cached result instead of a custom context projection', async () => {
  const cache = enableCache();
  write('console.log(process.argv.at(-1))');
  const target = new ScriptCompletionProvider(script);
  for (const projection of [false, true]) {
    const context = { prompt: { raw: '', label: '' }, vars: {}, toJSON: () => projection };
    expect(await target.callApi('same prompt', context)).toEqual({ output: String(projection) });
  }
  expect(cache.size).toBe(0);
});

it.runIf(process.platform !== 'win32')(
  'avoids caching a literal trailing quote in a filename',
  async () => {
    const cache = enableCache();
    const quoted = path.join(dir, "script.cjs'");
    fs.writeFileSync(quoted, 'console.log(JSON.parse(process.argv.at(-1)).vars.row)');
    const target = new ScriptCompletionProvider(`node "${quoted}"`);
    for (const row of ['one', 'two']) {
      expect(
        await target.callApi(prompt, { prompt: { raw: '', label: '' }, vars: { row } }),
      ).toEqual({ output: row });
    }
    expect(cache.size).toBe(0);
  },
);
