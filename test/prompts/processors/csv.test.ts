import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';
import cliState from '../../../src/cliState';
import { generateIdFromPrompt } from '../../../src/models/prompt';
import { readPrompts } from '../../../src/prompts';
import { doesPromptRefMatch } from '../../../src/util/promptMatching';
import { createTempDir, removeTempDir } from '../../util/utils';

let directory: string;
beforeEach(() => {
  directory = createTempDir();
});
afterEach(() => removeTempDir(directory));

function csv(content: string, descriptor = {}) {
  writeFileSync(path.join(directory, 'rows.csv'), content);
  return readPrompts([{ raw: 'rows.csv', ...descriptor }], directory);
}

it('numbers headerless lines in file order, skipping blank lines', async () => {
  expect(await csv('First\r\n \r\nSecond')).toEqual([
    { raw: 'First', label: 'Prompt 1 - First' },
    { raw: 'Second', label: 'Prompt 2 - Second' },
  ]);
});

it('retains the descriptor identity when the header leaves just one row', async () => {
  expect(
    await csv('Prompt\r\nTell me about {{topic}}', { label: 'Group', id: 'original' }),
  ).toEqual([{ raw: 'Tell me about {{topic}}', label: 'Group', id: 'original' }]);
});

it('disambiguates repeated single-column prompts under the base label', async () => {
  expect(await csv('prompt\nSame\nSame', { label: 'Group', id: 'shared' })).toEqual([
    { raw: 'Same', label: 'Group: Same', id: 'shared:1' },
    { raw: 'Same', label: 'Group: Same (row 2)', id: 'shared:2' },
  ]);
});

it('reserves explicit labels even when both the synthesized label and its first suffix collide', async () => {
  const rows = await csv('prompt,label\nFirst,\nSecond,Group: First\nThird,Group: First (row 1)', {
    label: 'Group',
    id: 'shared',
  });
  expect(rows).toEqual([
    { raw: 'First', label: 'Group: First (row 1.2)', id: 'shared:1' },
    { raw: 'Second', label: 'Group: First', id: 'shared:2' },
    { raw: 'Third', label: 'Group: First (row 1)', id: 'shared:3' },
  ]);
  expect(rows.every((row) => doesPromptRefMatch('shared', row))).toBe(true);
});

it('keeps quoted delimiters and newlines intact, ignoring the BOM and missing prompts', async () => {
  const rows = await cliState.withEnv({ PROMPTFOO_CSV_DELIMITER: ';' }, () =>
    csv('\uFEFFprompt;label\r\n"Ask; ""who?""\r\n{{name}}";Question\r\n;Ignore\r\nEnd;'),
  );
  expect(rows).toEqual([
    { raw: 'Ask; "who?"\r\n{{name}}', label: 'Question' },
    { raw: 'End', label: 'Prompt 2 - End' },
  ]);
});

it('preserves malformed delimited lines with distinct labels and IDs on fallback', async () => {
  const rows = await csv('prompt\n"Tell me about {{topic}},"Basic Query"\n"Unclosed', {
    label: 'Group',
    id: 'shared',
  });
  expect(rows).toEqual([
    {
      raw: '"Tell me about {{topic}},"Basic Query"',
      label: 'Group: "Tell me about {{topic}},"Basic Query"',
      id: 'shared:1',
    },
    { raw: '"Unclosed', label: 'Group: "Unclosed', id: 'shared:2' },
  ]);
});

it('honors strict quoting for an embedded quote in an unquoted field', async () => {
  const source = 'prompt,label\nSay "hello",Greeting';
  const read = (strict: string) =>
    cliState.withEnv({ PROMPTFOO_CSV_STRICT: strict }, () => csv(source));
  expect(await read('false')).toEqual([{ raw: 'Say "hello"', label: 'Greeting' }]);
  expect((await read('true')).map((row) => row.raw)).toEqual([
    'prompt,label',
    'Say "hello",Greeting',
  ]);
});

it('keeps identical CSV contents in separate glob files selectable by file and row', async () => {
  for (const file of ['one.csv', 'two.csv']) {
    writeFileSync(path.join(directory, file), 'prompt\nFirst\nSecond');
  }
  const config = { temperature: 0 };
  const rows = await readPrompts([{ id: 'file://*.csv', label: 'Group', config }], directory);
  rows.sort((left, right) => left.id!.localeCompare(right.id!));
  expect(rows).toEqual([
    { id: 'file://*.csv:one.csv:1', raw: 'First', label: 'Group: one.csv: First', config },
    { id: 'file://*.csv:one.csv:2', raw: 'Second', label: 'Group: one.csv: Second', config },
    { id: 'file://*.csv:two.csv:1', raw: 'First', label: 'Group: two.csv: First', config },
    { id: 'file://*.csv:two.csv:2', raw: 'Second', label: 'Group: two.csv: Second', config },
  ]);
  expect(new Set(rows.map(generateIdFromPrompt)).size).toBe(4);
});

it('strips the BOM from headerless single-column prompts', async () => {
  expect(await csv('\uFEFFExplain photosynthesis\nExplain gravity')).toEqual([
    { raw: 'Explain photosynthesis', label: 'Prompt 1 - Explain photosynthesis' },
    { raw: 'Explain gravity', label: 'Prompt 2 - Explain gravity' },
  ]);
});

it.each([
  ['no header', ''],
  ['a prompt header', 'prompt\n'],
  ['a capitalized prompt header', 'Prompt\n'],
])('keeps quoted single-column prompts with %s', async (_, header) => {
  const firstPrompt = 'Compare red, green, and blue\nInclude examples';
  expect(await csv(`${header}"${firstPrompt}"\nExplain gravity`)).toEqual([
    { raw: firstPrompt, label: `Prompt 1 - ${firstPrompt}` },
    { raw: 'Explain gravity', label: 'Prompt 2 - Explain gravity' },
  ]);
});

it('reports no prompts for multi-column CSV without a prompt column', async () => {
  await expect(csv('query,label\nExplain gravity,Science')).rejects.toThrow('There are no prompts');
});

it.each(['Say ""yes""', 'Say ""yes"", please'])(
  'keeps indentation next to the quoted prompt %s',
  async (quoted) => {
    const rows = await csv(`  \n prompt \n"${quoted}\nand explain"\n  \n  plain text  `);
    expect(rows.map((row) => row.raw)).toEqual([
      `${quoted.replaceAll('""', '"')}\nand explain`,
      '  plain text  ',
    ]);
  },
);

it('ignores padding outside quoted prompts while preserving whitespace inside', async () => {
  const rows = await csv('prompt\r\n  "  Compare red, green\r\nand blue  " \r\n\r\n  End  ');
  expect(rows.map((row) => row.raw)).toEqual(['  Compare red, green\r\nand blue  ', '  End  ']);
});

it('keeps Unicode indentation and ignores blank rows around a padded quoted field', async () => {
  const rows = await csv('\uFEFF\u00a0\n\u00a0"café"\n\u2002日本語');
  expect(rows.map((row) => row.raw)).toEqual(['café', '\u2002日本語']);
});

it('excludes mixed line endings from plain prompts while keeping quoted newlines', async () => {
  const rows = await csv('prompt\n"A,\r\nB"\r\n  x  \r\n');
  expect(rows.map((row) => row.raw)).toEqual(['A,\r\nB', '  x  ']);
});
