import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';
import cliState from '../../../src/cliState';
import { evaluate } from '../../../src/evaluator';
import Eval from '../../../src/models/eval';
import { resolveConfigs } from '../../../src/util/config/load';
import { createTempDir, removeTempDir } from '../utils';

let root: string;
const cwd = process.cwd();
beforeEach(() => {
  root = fs.realpathSync(createTempDir());
  process.chdir(root);
});
afterEach(() => {
  process.chdir(cwd);
  removeTempDir(root);
});

function write(name: string, contents: string | Buffer, mode?: number) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, { mode });
  return file;
}
const config = (prompts: unknown, settings: object = {}, directory = '') =>
  write(
    path.join(directory, 'config.json'),
    JSON.stringify({ prompts, providers: ['echo'], tests: [{ vars: {} }], ...settings }),
  );
const resolve = async (...files: string[]) =>
  cliState.withConfig(undefined, () =>
    cliState.withBasePath(undefined, () => resolveConfigs({ config: files }, {})),
  );
async function outputs({ testSuite, config }: Awaited<ReturnType<typeof resolve>>) {
  const run = new Eval(config);
  await evaluate(testSuite, run, { cache: false, maxConcurrency: 1 });
  return run.results.map((row) => {
    expect(row).toMatchObject({ success: true });
    return row.response?.output;
  });
}

const cases = ['relative', 'absolute', 'parent'];
it.each(cases)('keeps cwd labels for file and glob selectors (%s config path)', async (mode) => {
  write('project/prompts/multi.txt', 'First {{topic}}\n---\nSecond {{topic}}\n');
  write('project/prompts/doc.md', 'Markdown {{topic}}\n');
  write('project/prompts/extra-a.txt', 'Extra A');
  write('project/prompts/extra-b.txt', 'Extra B');
  write('prompts/multi.txt', 'wrong directory');
  const display = (file: string) => path.join(mode === 'parent' ? 'project' : '', 'prompts', file);
  const text = display('multi.txt');
  const doc = display('doc.md');
  const providers = [{ id: 'echo', prompts: [text, doc] }];
  const file = config(
    ['file://prompts/multi.txt', 'file://prompts/doc.md', 'prompts/extra-*.txt'],
    { providers, tests: [{ prompts: [text, display('extra-a.txt')], vars: { topic: 'labels' } }] },
    'project',
  );
  if (mode !== 'parent') {
    process.chdir(path.dirname(file));
  }
  const selected = await resolve(mode === 'absolute' ? file : path.relative(process.cwd(), file));
  const prompts = selected.testSuite.prompts;
  expect(prompts.slice(0, 3)).toMatchObject([
    { raw: 'First {{topic}}', label: text + ': First {{topic}}' },
    { raw: 'Second {{topic}}', label: text + ': Second {{topic}}' },
    { raw: 'Markdown {{topic}}\n', label: doc + ': Markdown {{topic}}\n...' },
  ]);
  expect(
    prompts
      .slice(3)
      .map((p) => p.label)
      .sort(),
  ).toEqual([display('extra-a.txt') + ': Extra A', display('extra-b.txt') + ': Extra B']);
  expect(await outputs(selected)).toEqual(['First labels', 'Second labels']);
});

it('preserves the authored path in each label while shortening the generated text filename', async () => {
  const sources = {
    md: 'Markdown prompt',
    j2: 'Template prompt',
    json: '"JSON prompt"',
    jsonl: '"JSONL prompt"',
    yaml: 'YAML prompt',
    cjs: 'module.exports = () => "JavaScript prompt";',
    py: 'print("Python prompt")',
    sh: '#!/bin/sh\necho "Shell prompt"',
  };
  const prompts = Object.entries(sources).map(([ext, source]) => {
    const name = 'labeled.' + ext;
    return { raw: 'file://' + name, label: 'Source ' + write(name, source) };
  });
  const labels = prompts.map((p) => p.label);
  const text = 'Source ' + write('labeled.txt', 'First\n---\nSecond');
  prompts.push({ raw: 'file://labeled.txt', label: text });
  const providers = [{ id: 'echo', prompts: labels }];
  const tests = [{ vars: {}, prompts: labels }];
  const selected = await resolve(config(prompts, { providers, tests }));
  expect(selected.testSuite.prompts.map((p) => p.label)).toEqual([
    ...labels,
    text + ': labeled.txt: First',
    text + ': labeled.txt: Second',
  ]);
  expect(selected.testSuite.providers[0].prompts).toEqual(labels);
});

it('retains an explicit empty body even when its ID names a real file', async () => {
  write('logical-empty.md', 'unwanted file content');
  const prompt = { id: 'file://logical-empty.md', raw: '', label: 'Blank' };
  expect((await resolve(config([prompt]))).testSuite.prompts).toMatchObject([prompt]);
});

it('preserves config-relative glob IDs across combined configs, chunk selection and reversed loading', async () => {
  const txt = 'file://prompts/*.txt';
  const md = 'file://prompts/*.md';
  const inputs = ['a', 'b'].map((name) => {
    write(name + '/prompts/x.txt', name + ' 1\n---\n' + name + ' 2');
    write(name + '/prompts/x.md', name + ' doc');
    const tests = [{ vars: {}, prompts: [txt + ':prompts/x.txt:2', md] }];
    return config(
      [
        { id: txt, label: name },
        { id: md, label: name },
      ],
      { providers: [{ id: 'echo', prompts: [txt] }], tests },
      name,
    );
  });
  function expected(name: string, base: string) {
    const prefix = name + ': ' + path.join(base, 'prompts', 'x.txt') + ': ' + name;
    return [
      { raw: name + ' 1', id: txt + ':prompts/x.txt:1', label: prefix + ' 1' },
      { raw: name + ' 2', id: txt + ':prompts/x.txt:2', label: prefix + ' 2' },
      { raw: name + ' doc', id: md + ':prompts/x.md', label: name + ': prompts/x.md' },
    ];
  }
  const a = expected('a', 'a');
  const b = expected('b', 'b');
  expect((await resolve(...inputs)).testSuite.prompts).toMatchObject([...a, ...b]);
  expect((await resolve(...inputs.reverse())).testSuite.prompts).toMatchObject([...b, ...a]);
  process.chdir(path.join(root, 'a'));
  const own = await resolve('config.json');
  expect(own.testSuite.prompts).toMatchObject(expected('a', ''));
  expect(await outputs(own)).toEqual(['a 2']);
});

it('dispatches only the CSV row whose authored label includes the absolute filename', async () => {
  const labels = ['Source ' + path.join(root, 'prompts.csv'), 'Source prompts.csv'];
  const contents =
    'prompt,label\nFirst,"' + labels[0].replace(/"/g, '""') + '"\nSecond,"' + labels[1] + '"\n';
  write('prompts.csv', contents);
  const providers = [{ id: 'echo', prompts: [labels[0]] }];
  const selected = await resolve(config(['file://prompts.csv'], { providers }));
  expect(selected.testSuite.prompts.map((p) => p.label)).toEqual(labels);
  expect(await outputs(selected)).toEqual(['First']);
});

it('keeps literal file contents equal to their absolute name on each processor', async () => {
  const files = ['self.txt', 'self.md', 'self.j2', 'self.sh'];
  for (const file of files) {
    write(file, path.join(root, file));
  }
  const { testSuite } = await resolve(config(files.map((name) => 'file://' + name)));
  expect(testSuite.prompts.map((p) => p.raw)).toEqual(files.map((name) => path.join(root, name)));
  for (const [i, name] of files.entries()) {
    expect(testSuite.prompts[i].label.startsWith(name)).toBe(true);
  }
});

it.each(['exec:', 'file://'])(
  'uses relative labels for %s scripts and binary display fallbacks',
  async (prefix) => {
    write('project/generate.sh', '#!/bin/sh\necho "Generated prompt"\n', 0o755);
    write('project/binary.exe', Buffer.from([0, 1, 2]));
    const providers = [{ id: 'echo', prompts: ['generate.sh'] }];
    const file = config([prefix + 'generate.sh', prefix + 'binary.exe'], { providers }, 'project');
    process.chdir(path.dirname(file));
    const selected = await resolve(file);
    expect(selected.testSuite.prompts).toMatchObject([
      { label: 'generate.sh' },
      { label: 'binary.exe', raw: 'binary.exe', function: expect.any(Function) },
    ]);
    if (process.platform !== 'win32') {
      expect(await outputs(selected)).toEqual(['Generated prompt']);
    }
  },
);
