import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(import.meta.dirname, '..');
const rootOwnedPrefixes = ['src/', 'test/', 'scripts/'];
const externalProjectPrefixes = ['src/app/', 'test/code-scan-action/'];

function getRootTypeScriptFiles(): string[] {
  return execFileSync('git', ['ls-files', '-z'], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(
      (filePath) =>
        /\.(?:[cm]?ts|tsx)$/.test(filePath) &&
        (!filePath.includes('/') ||
          rootOwnedPrefixes.some((prefix) => filePath.startsWith(prefix))) &&
        !externalProjectPrefixes.some((prefix) => filePath.startsWith(prefix)),
    )
    .sort();
}

function getRootProjectFiles(): Set<string> {
  const compilerPath = fileURLToPath(
    new URL('./bin/tsc', import.meta.resolve('typescript/package.json')),
  );
  const compilerOutput = execFileSync(process.execPath, [compilerPath, '--showConfig'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  const config: { files: string[] } = JSON.parse(compilerOutput);

  return new Set(
    config.files.map((filePath) =>
      path.relative(repoRoot, path.resolve(repoRoot, filePath)).split(path.sep).join('/'),
    ),
  );
}

export function findMissingRootTypeScriptFiles(): string[] {
  const projectFiles = getRootProjectFiles();
  // Unstaged deletions still appear in the index.
  return getRootTypeScriptFiles().filter(
    (file) =>
      !projectFiles.has(file) && lstatSync(path.join(repoRoot, file), { throwIfNoEntry: false }),
  );
}

export function runTypeScriptCoverageCheck(): number {
  const missingFiles = findMissingRootTypeScriptFiles();

  if (missingFiles.length === 0) {
    return 0;
  }

  console.error('Root tsconfig.json is not type-checking these tracked TypeScript files:');
  for (const filePath of missingFiles) {
    console.error(`- ${filePath}`);
  }
  console.error(
    'Add them to the root project, or add the owning subtree to externalProjectPrefixes with a separate typecheck.',
  );
  return 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = runTypeScriptCoverageCheck();
  } catch (error) {
    console.error(
      `Failed to verify root TypeScript coverage: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
