import fs from 'node:fs';
import path from 'node:path';

import { expect, it, onTestFinished } from 'vitest';
import { JsonlFileWriter } from '../../src/util/exportToFile/writeToFile';
import { createTempDir, removeTempDir } from './utils';

function destination() {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  return path.join(dir, 'results.jsonl');
}

it('leaves existing and absent files untouched when the run produces no rows', async () => {
  const file = destination();
  await new JsonlFileWriter(file).close();
  expect(fs.existsSync(file)).toBe(false);
  fs.writeFileSync(file, 'previous');
  await new JsonlFileWriter(file).close();
  expect(fs.readFileSync(file, 'utf8')).toBe('previous');
});

it('replaces previous output by default, appends on request and releases the destination on close', async () => {
  const file = destination();
  fs.writeFileSync(file, 'stale\n');
  const writer = new JsonlFileWriter(file);
  await writer.write({ message: 'first\nline' });
  await writer.write({ score: 0 });
  await writer.close();
  await writer.close();
  const appender = new JsonlFileWriter(file, { append: true });
  await appender.write({ pass: false });
  await appender.close();
  expect(fs.readFileSync(file, 'utf8')).toBe(
    '{"message":"first\\nline"}\n{"score":0}\n{"pass":false}\n',
  );
  // Removing the directory immediately exercises the Windows close race.
  fs.rmSync(file);
  fs.rmdirSync(path.dirname(file));
});

it('propagates the filesystem error and destination from the first write through close', async () => {
  const file = path.join(destination(), 'missing-parent.jsonl');
  const writer = new JsonlFileWriter(file);
  await expect(writer.write({ score: 1 })).rejects.toThrow(
    'Failed to write JSONL output ' + file + ': ENOENT',
  );
  await expect(writer.close()).rejects.toThrow('Failed to close JSONL output ' + file + ': ENOENT');
});
