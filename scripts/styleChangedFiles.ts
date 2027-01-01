import { isUtf8 } from 'node:buffer';
import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const diff = execFileSync(
  'git',
  ['diff', '--name-only', '-z', '--diff-filter=ACMRTUXB', 'origin/main', '--'],
  { maxBuffer: Infinity },
);
if (!isUtf8(diff)) {
  console.error(
    'Git returned a filename with invalid UTF-8. Rename it before running this command.',
  );
  process.exit(1);
}
const changedFiles = diff.toString('utf8').split('\0');

function runOnChangedFiles(cli: string, args: string[], extensions: RegExp) {
  function write(batch: string[]) {
    const entry = fileURLToPath(import.meta.resolve(cli));
    const { status, error } = spawnSync(
      process.execPath,
      [entry, ...args, '--write', '--', ...batch],
      { stdio: 'inherit' },
    );
    if (error) {
      throw error;
    }
    if (status !== 0) {
      process.exit(status ?? 1);
    }
  }

  // Leave room for the executable in the Windows command line.
  let batch: string[] = [];
  let length = 0;
  for (const file of changedFiles) {
    // Prettier interprets missing literal paths from sparse checkouts as globs.
    if (!extensions.test(file) || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
      continue;
    }
    const size = file.length + 3; // Quotes and a space
    if (batch.length && length + size > 24_000) {
      write(batch);
      batch = [];
      length = 0;
    }
    batch.push(file);
    length += size;
  }
  if (batch.length) {
    write(batch);
  }
}

const biome = '@biomejs/biome/bin/biome';
if (process.argv[2] === 'lint') {
  runOnChangedFiles(biome, ['lint'], /\.(js|ts|tsx)$/);
} else {
  runOnChangedFiles(biome, ['check'], /\.(js|jsx|mjs|cjs|ts|tsx|json)$/);
  runOnChangedFiles('prettier/bin/prettier.cjs', [], /\.(css|scss|html|md|mdc|mdx|yaml|yml)$/);
}
