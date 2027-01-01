import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, expect, it, onTestFinished, vi } from 'vitest';
import { MAX_BLOB_SIZE_BYTES } from '../../../src/codeScan/constants/filtering';
import * as gitCommand from '../../../src/codeScan/git/command';
import { createFilesystemSnapshot } from '../../../src/codeScan/mcp/snapshot';
import { createTempDir, removeTempDir } from '../../util/utils';

// Keep Git subprocesses and their trace files outside the snapshot directory.
vi.mock('node:os', { spy: true });

let repository: string;
let compare: string;
const source = 'src/some code.ts';
const privateError = {
  name: 'FilesystemMcpError',
  message: 'Unable to prepare a private full-scan snapshot. Use --diffs-only to scan the diff.',
};

beforeAll(() => {
  repository = createTempDir();
  const author = ['-c', 'user.name=Snapshot', '-c', 'user.email=test@example.com'];
  const git = (...args: string[]) =>
    execFileSync('git', [...author, '-c', 'commit.gpgSign=false', ...args], {
      cwd: repository,
      encoding: 'utf8',
    }).trim();
  function write(name: string, contents: string | Buffer) {
    const file = path.join(repository, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, contents);
  }

  git('init', '--quiet', '--template=');
  write(source, 'export const value = 1;');
  write('src/notes.custom', 'first line\nsecond line\n');
  write('src/tokenizer.ts', 'export function pick(key: string) { return key || "key-short"; }');
  // Separator comments, as in src/types/codeScan.ts.
  const banner = ['=', '-', '_', '+', '/'].map((char) => `// ${char.repeat(64)}`).join('\n');
  write(
    'src/banner.ts',
    `${banner}\nsessionId: z.string(),\n[key: string]: unknown;\n| --- | ${'-'.repeat(74)} |\n`,
  );
  // A wide table with short cells has no long run to exempt.
  write('src/table.md', `| ${'-'.repeat(30)} | ${'-'.repeat(29)} |\nAPI_KEY=process.env.KEY`);
  write('src/literal.ts', `${banner}\nconst value = "${'-'.repeat(64)}";`);
  write('src/staging.yaml', `api_key: |-\n  ${'+_/+--++//=/=_--'.repeat(4)}\n`);
  write('src/marked.yaml', `api_key: |-\n  # ${'-'.repeat(64)}\n`);
  write('src/nested.yaml', `service:\n  api_key: &p |-\n    # ${'-'.repeat(64)}\n`);
  write('src/multiline.ts', 'const api_key = `\n' + banner + '\n`;');
  write('src/computed.ts', "config['api_key'] = `\n" + banner + '\nvalue\n`;');
  write('src/schema.ts', banner + "\nconst schema = { apiKey: z.string().default('example') };");
  write('src/opaque.txt', '-'.repeat(64));
  write('src/encoded.ts', `${banner}\n${'Zm9vYmFy'.repeat(8)}`);
  write('app/lib/feature.ts', 'API_KEY=process.env.SERVICE_KEY');
  for (const name of [
    'dist/generated.js',
    '.github/dist/generated.js',
    'config/clientCredentials.json',
    'config/.env.production',
    'config/private.pem',
    'config/secrets.json',
    'credentials/nested/normal.ts',
  ]) {
    write(name, 'ordinary text');
  }
  // Hide a NUL between the diff classifier's samples.
  const binary = Buffer.alloc(512, 'a');
  binary[100] = 0;
  write('src/opaque.ts', binary);
  write('src/large.ts', Buffer.alloc(MAX_BLOB_SIZE_BYTES + 1, 'a'));
  write('src/service-config.json', '{"password":"example-only-test-value"}');
  write('settings.txt', 'API_KEY=test-value-for-fixture\n');
  write('src/otherwise-normal.ts', '-----BEGIN PRIVATE KEY-----');
  write('src/headers.ts', 'Bearer ' + 'x'.repeat(12));
  write('src/sample.ts', 'sk-' + 'x'.repeat(20));
  // Reuse a private blob across batches, with public files on both sides.
  for (let i = 0; i < 16; i++) {
    write(`src/request-${i}.txt`, 'Basic ' + 'x'.repeat(12));
  }
  git('add', '--force', '.');
  git('commit', '-qm', 'base');
  const commit = git('rev-parse', 'HEAD');
  write('shortcut.ts', 'local-only.ts');
  const link = git('hash-object', '-w', 'shortcut.ts');
  git('update-index', '--add', '--cacheinfo', `120000,${link},shortcut.ts`);
  git('update-index', '--add', '--cacheinfo', `160000,${commit},dependency`);
  git('commit', '-qm', 'special entries');
  compare = git('rev-parse', 'HEAD');

  write(source, 'later commit');
  git('commit', '-qm', 'later revision', '--', source);
  write(source, 'staged modification');
  git('add', source);
  write(source, 'local modification');
  write('src/untracked.ts', 'local fixture');
  write('local-only.ts', 'local fixture');
  write('shortcut.ts', 'readable worktree fixture');
  write('dependency/nested.ts', 'submodule fixture');
});

afterEach(() => {
  vi.mocked(tmpdir).mockReset();
  vi.restoreAllMocks();
});
afterAll(() => removeTempDir(repository));

it('serves only public regular files from the requested commit, leaving the checkout intact', async () => {
  const snapshot = await createFilesystemSnapshot(repository, compare);
  try {
    expect(snapshot.commit).toBe(compare);
    expect((await readdir(snapshot.rootDir)).sort()).toEqual(['app', 'src']);
    expect((await readdir(path.join(snapshot.rootDir, 'src'))).sort()).toEqual([
      'banner.ts',
      'notes.custom',
      'some code.ts',
      'table.md',
      'tokenizer.ts',
    ]);
    const read = (name: string) => readFile(path.join(snapshot.rootDir, name), 'utf8');
    expect(await read(source)).toBe('export const value = 1;');
    expect(await read('src/notes.custom')).toBe('first line\nsecond line\n');
  } finally {
    await snapshot.dispose();
  }
  await expect(readdir(snapshot.rootDir)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(path.join(repository, source), 'utf8')).toBe('local modification');
});

it('scopes nested snapshots to their subtree while preserving repository-relative paths', async () => {
  const snapshot = await createFilesystemSnapshot(path.join(repository, 'app'));
  onTestFinished(snapshot.dispose);
  expect(await readdir(snapshot.rootDir)).toEqual(['app']);
  expect(await readFile(path.join(snapshot.rootDir, 'app/lib/feature.ts'), 'utf8')).toBe(
    'API_KEY=process.env.SERVICE_KEY',
  );
});

it('excludes a nested subtree if its ancestor is private', async () => {
  const snapshot = await createFilesystemSnapshot(path.join(repository, 'credentials/nested'));
  onTestFinished(snapshot.dispose);
  expect(await readdir(snapshot.rootDir)).toEqual([]);
});

it('refuses temporary storage inside the checkout even for a nested scan', async () => {
  const temp = path.join(repository, 'scratch');
  mkdirSync(temp, { recursive: true });
  vi.mocked(tmpdir).mockReturnValue(temp);
  await expect(createFilesystemSnapshot(path.join(repository, 'app'))).rejects.toMatchObject(
    privateError,
  );
  expect(tmpdir).toHaveReturnedWith(temp);
  expect(await readdir(temp)).toEqual([]);
});

it('rejects a missing ref privately before starting other Git processes', async () => {
  const commands = vi.spyOn(gitCommand, 'runGit');
  await expect(
    createFilesystemSnapshot(repository, 'missing-private-branch'),
  ).rejects.toMatchObject(privateError);
  expect(commands).toHaveBeenCalledOnce();
});

it.each(['wrong ID', 'short body'])('cleans up after a %s from Git', async (fault) => {
  const temp = createTempDir();
  onTestFinished(() => removeTempDir(temp));
  vi.mocked(tmpdir).mockReturnValue(temp);
  let allocated = false;
  const read = gitCommand.readGitBlobBatch;
  vi.spyOn(gitCommand, 'readGitBlobBatch').mockImplementationOnce(async (...args) => {
    const batch = await read(...args);
    allocated = (await readdir(temp)).length > 0;
    if (fault === 'short body') {
      return batch.subarray(0, -2);
    }
    // Change the object ID without changing the length or the Git header syntax.
    batch.write(batch[0] === '0'.charCodeAt(0) ? '1' : '0');
    return batch;
  });
  await expect(createFilesystemSnapshot(repository, compare)).rejects.toMatchObject(privateError);
  expect(allocated).toBe(true);
  expect(await readdir(temp)).toEqual([]);
});
