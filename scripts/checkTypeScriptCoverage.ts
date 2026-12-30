import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { normalizePath, readLayerConfig } from './architectureUtils';

const repoRoot = path.resolve(import.meta.dirname, '..');
const rootOwnedPrefixes = ['src/', 'test/', 'scripts/'];
const externalProjectPrefixes = ['src/app/', 'test/code-scan-action/'];

interface ProjectConfig {
  files?: string[];
  references?: { path: string }[];
}

function isTypeScriptFile(filePath: string): boolean {
  return /\.(?:[cm]?ts|tsx)$/.test(filePath);
}

function hasPrefix(filePath: string, prefixes: string[]): boolean {
  return prefixes.some((prefix) => filePath.startsWith(prefix));
}

function isProductFile(filePath: string, configuredRoots: string[]): boolean {
  return (
    filePath.startsWith('packages/') ||
    (!hasPrefix(filePath, rootOwnedPrefixes) &&
      configuredRoots.some((root) => filePath === root || filePath.startsWith(`${root}/`)))
  );
}

function getConfiguredRoots(repositoryRoot: string): string[] {
  return fs.existsSync(path.join(repositoryRoot, 'architecture/layers.json'))
    ? readLayerConfig(repositoryRoot).layers.flatMap((layer) => layer.roots)
    : [];
}

export function getTrackedTypeScriptFiles(
  repositoryRoot = repoRoot,
  configuredRoots = getConfiguredRoots(repositoryRoot),
): string[] {
  return execFileSync('git', ['ls-files', '-z'], {
    cwd: repositoryRoot,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean)
    .map(normalizePath)
    .filter(
      (filePath) =>
        isTypeScriptFile(filePath) &&
        (!filePath.includes('/') ||
          hasPrefix(filePath, rootOwnedPrefixes) ||
          isProductFile(filePath, configuredRoots)) &&
        !hasPrefix(filePath, externalProjectPrefixes),
    )
    .sort();
}

function runCompiler(configPath: string, repositoryRoot: string, args: string[]): string {
  const compilerPath = fileURLToPath(
    new URL('./bin/tsc', import.meta.resolve('typescript/package.json')),
  );
  const result = spawnSync(process.execPath, [compilerPath, '--project', configPath, ...args], {
    cwd: repositoryRoot,
    encoding: 'utf8',
    // The root project can produce a large file list.
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const output = args.includes('--listFilesOnly')
      ? result.stdout
          .split(/\r?\n/)
          .filter((line) => /\berror TS\d+:/.test(line) || /^\s+\S/.test(line))
          .join('\n')
      : result.stdout;
    const diagnostics = [output.trim(), result.stderr.trim()].filter(Boolean).join('\n');
    throw new Error(
      `Could not read TypeScript project ${normalizePath(path.relative(repositoryRoot, configPath))}:\n${diagnostics || `Compiler exited with status ${result.status}`}`,
    );
  }
  return result.stdout;
}

function readProjectConfig(configPath: string, repositoryRoot: string): ProjectConfig {
  // --showConfig can discard invalid options without returning an error.
  // Validate project and reference options without expanding transitive imports.
  runCompiler(configPath, repositoryRoot, ['--listFilesOnly', '--noResolve', '--pretty', 'false']);
  return JSON.parse(runCompiler(configPath, repositoryRoot, ['--showConfig']));
}

function getProjectFiles(
  config: ProjectConfig,
  configPath: string,
  repositoryRoot: string,
): Set<string> {
  return new Set(
    (config.files ?? []).map((filePath) =>
      normalizePath(
        path.relative(repositoryRoot, path.resolve(path.dirname(configPath), filePath)),
      ),
    ),
  );
}

export function getRootProjectFiles(repositoryRoot = repoRoot): Set<string> {
  const configPath = path.join(repositoryRoot, 'tsconfig.json');
  return getProjectFiles(readProjectConfig(configPath, repositoryRoot), configPath, repositoryRoot);
}

export function findMissingRootTypeScriptFiles(repositoryRoot = repoRoot): string[] {
  repositoryRoot = fs.realpathSync(repositoryRoot);
  const rootConfigPath = path.join(repositoryRoot, 'tsconfig.json');
  const rootConfig = readProjectConfig(rootConfigPath, repositoryRoot);
  const projectFiles = getProjectFiles(rootConfig, rootConfigPath, repositoryRoot);
  const productProjectFiles = new Map([['', new Set(projectFiles)]]);
  const configuredRoots = getConfiguredRoots(repositoryRoot);
  const visited = new Set([rootConfigPath]);

  function visitReferences(config: ProjectConfig, configPath: string): void {
    for (const reference of config.references ?? []) {
      const referencePath = path.resolve(path.dirname(configPath), reference.path);
      // Canonicalize ownership so a symlink can't reassign an external project's files.
      const referencedConfigPath = fs.realpathSync(
        fs.statSync(referencePath).isDirectory()
          ? path.join(referencePath, 'tsconfig.json')
          : referencePath,
      );
      const projectDir = normalizePath(
        path.relative(repositoryRoot, path.dirname(referencedConfigPath)),
      );
      if (
        visited.has(referencedConfigPath) ||
        projectDir === '..' ||
        projectDir.startsWith('../') ||
        path.isAbsolute(projectDir)
      ) {
        continue;
      }
      visited.add(referencedConfigPath);
      const referencedConfig = readProjectConfig(referencedConfigPath, repositoryRoot);
      const prefix = projectDir && projectDir + '/';
      const ownedFiles = productProjectFiles.get(prefix) ?? new Set<string>();
      for (const file of getProjectFiles(referencedConfig, referencedConfigPath, repositoryRoot)) {
        ownedFiles.add(file);
      }
      productProjectFiles.set(prefix, ownedFiles);
      visitReferences(referencedConfig, referencedConfigPath);
    }
  }

  visitReferences(rootConfig, rootConfigPath);
  // A root-level reference can supplement the root project. A nearer project
  // owns its subtree, so parent membership cannot mask a missing file there.
  const projects = [...productProjectFiles].sort(([a], [b]) => b.length - a.length);
  return getTrackedTypeScriptFiles(repositoryRoot, configuredRoots).filter((file) => {
    const owner = isProductFile(file, configuredRoots)
      ? projects.find(([prefix]) => file.startsWith(prefix))![1]
      : projectFiles;
    return !owner.has(file);
  });
}

export function runTypeScriptCoverageCheck(): number {
  const missingFiles = findMissingRootTypeScriptFiles();

  if (missingFiles.length === 0) {
    return 0;
  }

  console.error('Tracked TypeScript files are missing from their owning compiler project:');
  for (const filePath of missingFiles) {
    console.error(`- ${filePath}`);
  }
  console.error(
    'Add them to their owning tsconfig: the nearest referenced project for packages or configured product roots, otherwise the root project.',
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
