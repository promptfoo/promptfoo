import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import cliState from '../../../src/cliState';
import { readPrompts } from '../../../src/prompts';
import { createTempDir, removeTempDir } from '../../util/utils';

let directory: string;
beforeEach(() => {
  directory = createTempDir();
});
afterEach(() => {
  removeTempDir(directory);
  vi.unstubAllEnvs();
});

it('assigns a stable ID and relative label to each nonempty chunk across files', async () => {
  const contents = '---\r\n First\r\n----\r\nline\r\n --- \r\n\r\n---\r\n Second\r\n---';
  writeFileSync(path.join(directory, 'chunks.txt'), contents);
  writeFileSync(path.join(directory, 'single.txt'), ' Only ');
  const config = { temperature: 0, literal: '{{env.KEY}} {% if true %}text{% endif %}' };
  const promptPathOrGlobs = [{ id: 'file://*.txt', label: 'Group', config }];
  const prompts = await readPrompts(promptPathOrGlobs, directory, '');
  prompts.sort((left, right) => left.id!.localeCompare(right.id!));
  const label = 'Group: chunks.txt: First\n----\nline';
  expect(prompts).toEqual([
    { id: 'file://*.txt:chunks.txt:1', raw: 'First\n----\nline', label, config },
    { id: 'file://*.txt:chunks.txt:2', raw: 'Second', label: 'Group: chunks.txt: Second', config },
    { id: 'file://*.txt:single.txt', raw: 'Only', label: 'Group: single.txt: Only', config },
  ]);
});

const separator = 'PROMPTFOO_PROMPT_SEPARATOR';
async function chunks() {
  return (await readPrompts('input.txt', directory)).map((prompt) => prompt.raw);
}

it('resolves separators at read time across process, env-file and concurrent suite scopes', async () => {
  writeFileSync(path.join(directory, 'input.txt'), 'A\r\n---\r\nB\r\n===\r\nC\r\n%%%\r\nD');
  vi.stubEnv(separator, '%%%');
  const processChunks = ['A\n---\nB\n===\nC', 'D'];
  const fileChunks = ['A\n---\nB', 'C\n%%%\nD'];
  const defaultChunks = ['A', 'B\n===\nC\n%%%\nD'];
  const scoped = (env: Record<string, string>) =>
    cliState.withEnv(env, async () => {
      await Promise.resolve();
      return chunks();
    });
  await cliState.withEnvFileOverrides({ [separator]: '===' }, async () => {
    const results = await Promise.all([
      scoped({ [separator]: '' }),
      scoped({ [separator]: '%%%' }),
      scoped({}),
    ]);
    expect(results).toEqual([defaultChunks, processChunks, fileChunks]);
    expect(await chunks()).toEqual(fileChunks);
  });
  expect(await chunks()).toEqual(processChunks);
  expect(await cliState.withConfig({ env: { [separator]: '' } }, chunks)).toEqual(defaultChunks);
  vi.stubEnv(separator, '');
  expect(await chunks()).toEqual(defaultChunks);
});
