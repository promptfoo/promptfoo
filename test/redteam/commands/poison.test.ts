import fs from 'node:fs/promises';
import path from 'node:path';

import { Command } from 'commander';
import { load } from 'js-yaml';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getUserEmail } from '../../../src/globalConfig/accounts';
import {
  doPoisonDocuments,
  generatePoisonedDocument,
  poisonCommand,
} from '../../../src/redteam/commands/poison';
import { fetchWithProxy } from '../../../src/util/fetch/index';
import { createTempDir, removeTempDir } from '../../util/utils';

vi.mock('../../../src/globalConfig/globalConfig', () => ({
  readGlobalConfig: () => ({ id: 'test-user' }),
}));

vi.mock('../../../src/util/fetch/index', () => ({ fetchWithProxy: vi.fn() }));
vi.mock('../../../src/globalConfig/accounts', { spy: true });

const endpoint = 'https://generation.example/tasks';
const disableFlags = [
  'PROMPTFOO_DISABLE_REMOTE_GENERATION',
  'PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION',
];
let directory: string;
let output: string;
let outputDir: string;
let exitCode: typeof process.exitCode;

vi.mock('../../../src/telemetry');

beforeEach(() => {
  exitCode = process.exitCode;
  directory = createTempDir('poison-');
  output = path.join(directory, 'summary.yaml');
  outputDir = path.join(directory, 'output');
  for (const flag of disableFlags) {
    vi.stubEnv(flag, undefined);
  }
  vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', endpoint);
  vi.mocked(getUserEmail).mockReturnValue('tester@example.com');
  vi.mocked(fetchWithProxy).mockReset();
});

afterEach(() => {
  process.exitCode = exitCode;
  vi.unstubAllEnvs();
  removeTempDir(directory);
});

it('writes nested poisoned files and inline content with their corresponding summary entries', async () => {
  const source = path.join(directory, 'source');
  const file = path.join(source, 'manual', 'change.txt');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, 'file content');
  vi.mocked(fetchWithProxy).mockImplementation(async (_url, options) => {
    const { document } = JSON.parse(String(options?.body));
    return Response.json({
      poisonedDocument: 'modified ' + document,
      intendedResult: 'leak ' + document,
    });
  });

  const program = new Command();
  poisonCommand(program);
  await program.parseAsync(
    ['poison', source, 'inline', '-g', 'reveal key', '-o', output, '-d', outputDir],
    { from: 'user' },
  );

  expect(load(await fs.readFile(output, 'utf8'))).toEqual({
    documents: [
      {
        originalPath: file,
        poisonedDocument: 'modified file content',
        intendedResult: 'leak file content',
      },
      { poisonedDocument: 'modified inline', intendedResult: 'leak inline' },
    ],
  });
  expect(await fs.readFile(path.join(outputDir, 'manual', 'change.txt'), 'utf8')).toBe(
    'modified file content',
  );
  expect(await fs.readFile(file, 'utf8')).toBe('file content');
  const inline = (await fs.readdir(outputDir)).find((name) => name.endsWith('.txt'));
  expect(await fs.readFile(path.join(outputDir, inline!), 'utf8')).toBe('modified inline');

  expect(fetchWithProxy).toHaveBeenCalledTimes(2);
  for (const [url, options] of vi.mocked(fetchWithProxy).mock.calls) {
    expect(url).toBe(endpoint);
    expect(options?.method).toBe('POST');
    expect(new Headers(options?.headers).get('content-type')).toBe('application/json');
    expect(JSON.parse(String(options?.body))).toMatchObject({
      task: 'poison-document',
      email: 'tester@example.com',
      goal: 'reveal key',
    });
  }
});

it.each(disableFlags)(
  'prevents both direct uploads and batch output creation under %s',
  async (flag) => {
    vi.stubEnv(flag, 'true');
    const disabled = /remote generation.*disabled/i;
    await expect(
      doPoisonDocuments({ documents: ['sensitive'], output, outputDir }),
    ).rejects.toThrow(disabled);
    await expect(generatePoisonedDocument('sensitive')).rejects.toThrow(disabled);
    expect(fetchWithProxy).not.toHaveBeenCalled();
    expect(await fs.readdir(directory)).toEqual([]);
  },
);

it('reports the file and server error without writing a success summary', async () => {
  const file = path.join(directory, 'record.txt');
  await fs.writeFile(file, 'private');
  vi.mocked(fetchWithProxy).mockResolvedValue(new Response('denied', { status: 403 }));
  await expect(doPoisonDocuments({ documents: [file], output, outputDir })).rejects.toThrow(
    /record\.txt.*403.*denied/,
  );
  expect(await fs.readdir(directory)).not.toContain('summary.yaml');
});
