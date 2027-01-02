import fs, { mkdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { processPrompts, readPrompts } from '../../src/prompts';
import { hashPrompt } from '../../src/prompts/utils';
import { createTempDir, removeTempDir } from '../util/utils';

const config = { temperature: 0, format: { type: 'json' }, literal: '{{env.KEY}}' };

it('preserves literal text, remote references and multiline file-shaped content', async () => {
  const literals = [
    'Hello {{name}}',
    'portkey://template.json',
    'langfuse://template.txt',
    'helicone://template.md',
    'Read\nfile.txt',
  ];
  expect(await readPrompts(literals)).toEqual(literals.map((raw) => ({ raw, label: raw })));
});

it('treats a prompt ending in a decimal number as literal text, not a file path (#12422)', async () => {
  const decimals = ['What is 0.20', 'The value is 3.14', 'Score: 99.9', 'x'.repeat(512) + ' 1.20'];
  expect(await readPrompts(decimals)).toEqual(decimals.map((raw) => ({ raw, label: raw })));
});

it('preserves a literal descriptor and its persisted label-based identity', async () => {
  const descriptor = { id: 'internal', label: 'abc', raw: 'Hello', config };
  const prompts = await readPrompts([descriptor]);
  expect(prompts).toEqual([descriptor]);
  expect(hashPrompt(prompts[0])).toBe(
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
});

it('keeps an authored prompt function even when its raw text resembles a missing file', async () => {
  const prompt = {
    label: 'Computed',
    raw: 'missing.txt',
    function: async () => 'computed',
    config,
  };
  expect(await readPrompts([prompt])).toEqual([prompt]);
});

it.each([{ input: [] }, { input: {} }, { input: '' }])(
  'rejects empty prompt input $input',
  async ({ input }) => {
    await expect(readPrompts(input)).rejects.toThrow(/invalid input prompt/i);
  },
);

it('rejects an entry missing both a body and an ID', async () => {
  await expect(readPrompts([{ label: 'Empty' }])).rejects.toThrow(/raw.*string/);
});

describe('prompt files', () => {
  let directory: string;
  beforeEach(() => {
    directory = createTempDir();
  });
  afterEach(() => removeTempDir(directory));

  const write = (file: string, content: string) =>
    writeFileSync(path.join(directory, file), content);
  const load = (input: Parameters<typeof readPrompts>[0]) => readPrompts(input, directory, '');

  it('preserves explicit file errors and strict lookup for decimal suffixes', async () => {
    await expect(load('file://missing.txt')).rejects.toThrow(/ENOENT/);
    await expect(load('file://v1.20')).rejects.toThrow(/no prompts/i);
    await expect(load(path.join(directory, 'v1.20'))).rejects.toThrow(/no prompts/i);
    await expect(load('./v1.20')).rejects.toThrow(/no prompts/i);
    write('v1.20', 'unsupported');
    await expect(load('v1.20')).rejects.toThrow(/no prompts/i);
    await expect(load('missing.txt')).rejects.toThrow(/ENOENT/);
    await cliState.withEnv({ PROMPTFOO_STRICT_FILES: 'true' }, async () => {
      await expect(load('Summarize changes in 1.20')).rejects.toThrow(/ENOENT/);
    });
  });

  it.runIf(process.platform !== 'win32')(
    'keeps missing glob targets out of prompt text',
    async () => {
      write('draft1.md', 'Hello');
      fs.symlinkSync('absent', path.join(directory, 'draft2.20'));
      expect((await load('file://draft*')).map((p) => p.raw)).toEqual(['Hello']);
    },
  );

  it('reads literal prompt paths even when the filename or directory looks like a glob', async () => {
    const literal = 'draft-{1..100}';
    for (const name of [literal, 'draft-1']) {
      write(name + '.md', name);
      mkdirSync(path.join(directory, name));
      write(name + '/prompt.md', name);
    }

    const base = path.join(directory, literal);
    expect(await readPrompts('file://prompt.md', base)).toMatchObject([{ raw: literal }]);
    expect(await load(`file://${literal}.md`)).toMatchObject([{ raw: literal }]);
    const matches = await load('file://draft-*.md');
    expect(matches.map((p) => p.raw).sort()).toEqual(['draft-1', literal]);
  });

  it('treats unmatched brackets in separate glob alternatives as literals', async () => {
    write('invoice[2026].txt', 'Invoice');
    write('quarter [Q1].txt', 'Quarter');
    write('invoices.txt', 'Other');

    const matches = await load('file://{invoice[*,quarter*]}.txt');
    expect(matches.map((prompt) => prompt.raw).sort()).toEqual(['Invoice', 'Quarter']);
  });

  it('respects padding and both endpoints in numbered prompt file globs', async () => {
    write('draft-0001.md', 'First');
    write('draft-0100.md', 'Last');
    write('draft-1.md', 'Unpadded');
    write('draft-0000.md', 'Before range');
    write('draft-0101.md', 'After range');

    const matches = await load('file://draft-{0001..0100}.md');
    expect(matches.map((prompt) => prompt.raw).sort()).toEqual(['First', 'Last']);
  });

  it('rejects a component with too many extglobs while accepting ordinary alternatives', async () => {
    write('one.md', 'First');
    write('two.md', 'Second');
    expect((await load('file://@(one|two).md')).map((p) => p.raw).sort()).toEqual([
      'First',
      'Second',
    ]);
    const component = '@(x)'.repeat(257);
    await expect(load('file://' + component + '.md')).rejects.toThrow(/too many extglobs/i);
  });

  it('recognizes a file suffix immediately before the final function separator', async () => {
    await cliState.withEnv({ PROMPTFOO_STRICT_FILES: 'true' }, async () => {
      for (const file of ['path/to/filename.py', 'path/to/filename.js', 'filename.jsonl']) {
        await expect(load('label:' + file + ':functionName')).rejects.toThrow(/ENOENT/);
      }
      const literal = 'filename.jsonl:label:functionName';
      expect(await load(literal)).toMatchObject([{ raw: literal }]);
    });
  });

  it.each(['prompts.jsonl', '*.jsonl'])(
    'preserves all rows of a large JSONL source %s with one read',
    async (source) => {
      const chat = (content: string) =>
        JSON.stringify([
          { role: 'system', content: 'Be helpful.' },
          { role: 'user', content },
        ]);
      const first = chat('Who won the world series in {{ year }}?');
      const last = chat('Who won the superbowl in {{ year }}?');
      write('prompts.jsonl', first + '\n' + '{}\n'.repeat(150_000) + last);
      const read = vi.spyOn(fs, 'readFileSync');
      syncBuiltinESMExports();
      try {
        const prompts = await load([source]);
        expect(prompts).toHaveLength(150_002);
        expect(prompts[0]).toEqual({ raw: first, label: 'prompts.jsonl: ' + first });
        expect(prompts.at(-1)).toEqual({ raw: last, label: 'prompts.jsonl: ' + last });
        expect(
          read.mock.calls.filter(([file]) => String(file).endsWith('prompts.jsonl')),
        ).toHaveLength(1);
      } finally {
        read.mockRestore();
        syncBuiltinESMExports();
      }
    },
  );

  it('uses legacy map keys as sources and values as authored labels', async () => {
    write('one.md', 'First');
    write('two.j2', 'Second');
    expect(await load({ 'one.md': 'A', 'two.j2': 'B' })).toEqual([
      { raw: 'First', label: 'A' },
      { raw: 'Second', label: 'B' },
    ]);
  });

  it('expands a Markdown glob relative to its base exactly once', async () => {
    write('one.md', 'First');
    write('two.md', 'Second');
    const prompts = await readPrompts(
      [{ id: 'file://*.md', label: 'Notes', config }],
      path.relative(process.cwd(), directory),
    );
    prompts.sort((a, b) => a.label.localeCompare(b.label));
    expect(prompts).toEqual([
      { raw: 'First', label: 'Notes: one.md', id: 'file://*.md:one.md', config },
      { raw: 'Second', label: 'Notes: two.md', id: 'file://*.md:two.md', config },
    ]);
  });

  it.each([
    ['prompt.txt', 'Hello'],
    ['prompt.md', 'Hello'],
    ['prompt.j2', 'Hello'],
    ['prompt.json', '["Hello"]'],
    ['prompt.jsonl', '["Hello"]'],
    ['prompt.yaml', '- Hello'],
    ['prompt.csv', 'prompt\nHello'],
    ['prompt.cjs', 'module.exports = () => "Hello";'],
    ['prompt.py', 'print("Hello")'],
    ['prompt.sh', 'echo Hello'],
  ])('keeps the authored ID of a prompt read from %s', async (file, content) => {
    write(file, content);
    expect(
      (await load([{ id: 'greeting', label: 'Greeting', raw: `file://${file}` }])).map((p) => p.id),
    ).toEqual(['greeting']);
    expect((await load([`file://${file}`])).map((p) => p.id)).toEqual([undefined]);
  });

  it('keeps the authored ID of an exec prompt', async () => {
    write('prompt.sh', 'echo Hello');
    expect(
      await load([{ id: 'greeting', label: 'Greeting', raw: 'exec:prompt.sh' }]),
    ).toMatchObject([{ id: 'greeting', label: 'Greeting' }]);
  });

  it.each([
    ['prompts.txt', 'First\n---\nSecond'],
    ['prompts.jsonl', '["First"]\n["Second"]'],
    ['prompts.csv', 'prompt\nFirst\nSecond'],
  ])('numbers the authored ID of each prompt in %s', async (file, content) => {
    write(file, content);
    expect(
      (await load([{ id: 'greeting', label: 'Greeting', raw: `file://${file}` }])).map((p) => p.id),
    ).toEqual(['greeting:1', 'greeting:2']);
  });

  it('resolves same-named files from their respective config directories in input order', async () => {
    const nested = path.join(directory, 'nested');
    mkdirSync(nested);
    write('same.md', 'Outer');
    write('nested/same.md', 'Inner');
    const prompts = await readPrompts(['same.md', 'same.md'], directory, '', [nested]);
    expect(prompts).toEqual([
      {
        raw: 'Inner',
        label: path.relative(process.cwd(), path.join(nested, 'same.md')) + ': Inner...',
      },
      { raw: 'Outer', label: 'same.md: Outer...' },
    ]);
  });

  it('keeps unmatched globs literal with their metadata, while strict lookup reports the missing path', async () => {
    const descriptor = { id: 'file://absent-*.md', label: 'Absent', config };
    expect(await load([descriptor])).toEqual([{ ...descriptor, raw: descriptor.id }]);
    await expect(
      cliState.withEnv({ PROMPTFOO_STRICT_FILES: 'true' }, () => load('absent.xyz')),
    ).rejects.toThrow(/ENOENT.*absent\.xyz/);
  });

  it.each([
    ['empty.txt', '---\n\n---'],
    ['header.csv', 'prompt\n'],
    ['none.jsonl', '\n'],
    ['unsupported.xyz', 'text'],
  ])('rejects %s even after an earlier prompt loaded', async (file, content) => {
    write(file, content);
    await expect(load(['First', file])).rejects.toThrow('no prompts in "' + file + '"');
  });

  it('reads a Jinja2 template verbatim while shortening only its generated label', async () => {
    const prefix = 'x'.repeat(50);
    const template = prefix + '\n---\n{% if user %}{{user}}{% endif %}\n';
    write('prompt.j2', template);
    expect(await load([{ raw: 'prompt.j2', config }])).toEqual([
      { raw: template, label: 'prompt.j2: ' + prefix + '...', config },
    ]);
  });

  it.each([
    ['chat.json', '\uFEFF [ { "role": "user", "content": "file://inner.yaml" } ]'],
    ['chat.yml', '- role: user\n  content: file://inner.yaml'],
  ])(
    'resolves file references inside nested messages in %s and emits a single compact message array',
    async (file, content) => {
      write(file, content);
      write(
        'inner.yaml',
        'value: Hello {{name}}\nkey: "value with    spaces"\ntemplate: "{{ variable }}   "\nempty: ""\nmissing: ~',
      );
      const prompts = await cliState.withBasePath(directory, () =>
        load([{ raw: file, label: 'Chat', config }]),
      );
      expect(prompts).toEqual([
        {
          raw: '[{"role":"user","content":{"value":"Hello {{name}}","key":"value with    spaces","template":"{{ variable }}   ","empty":"","missing":null}}]',
          label: 'Chat',
          config,
        },
      ]);
    },
  );

  it.each([
    ['broken.json', '{ "bad": }'],
    ['broken.yaml', 'value: ['],
  ])('retains the raw template when %s cannot be parsed', async (file, content) => {
    write(file, content);
    expect(await load(file)).toEqual([{ raw: content, label: file + ': ' + content }]);
  });

  it('ignores whitespace-only JSONL rows without changing the remaining prompt or label', async () => {
    const record = '  {"message":"hello"}  ';
    write('single.jsonl', '  \r\n' + record + '\r\n\t\r\n');
    expect(await load('single.jsonl')).toEqual([{ raw: record, label: 'single.jsonl' }]);
  });

  it('removes the leading BOM from JSONL while preserving record text and ignoring empty lines', async () => {
    write('rows.jsonl', '\uFEFF{ "first": "A" }\r\n\r\n{"second":"B"}\r\n');
    write('one.jsonl', '{"last":1}\n');
    expect(await load([{ raw: 'rows.jsonl', label: 'Row', config }, 'one.jsonl'])).toEqual([
      { raw: '{ "first": "A" }', label: 'Row: { "first": "A" }', config },
      { raw: '{"second":"B"}', label: 'Row: {"second":"B"}', config },
      { raw: '{"last":1}', label: 'one.jsonl' },
    ]);
    expect(
      (await load(['rows.jsonl', { id: 'one.jsonl', label: 'Single' }])).map((p) => p.label),
    ).toEqual(['rows.jsonl: { "first": "A" }', 'rows.jsonl: {"second":"B"}', 'Single']);
  });

  it('flattens file batches among functions, descriptors and structured messages from the Node API', async () => {
    write('rows.csv', 'prompt,label\nFirst,A\nSecond,B');
    function greet() {
      return 'Hello';
    }
    const descriptor = { raw: 'Raw', label: 'Authored', config };
    const messages = [{ role: 'user', content: 'Hi' }];
    const prompts = await processPrompts([greet, 'rows.csv', descriptor, messages], directory);
    expect(prompts).toEqual([
      { raw: greet.toString(), label: 'greet', function: greet },
      { raw: 'First', label: 'A' },
      { raw: 'Second', label: 'B' },
      descriptor,
      { raw: '[{"role":"user","content":"Hi"}]', label: '[{"role":"user","content":"Hi"}]' },
    ]);
  });
});
