import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { normalizePath, readLayerConfig } from './architectureUtils';

const repoRoot = path.resolve(import.meta.dirname, '..');
const rootOwnedPrefixes = ['src/', 'test/', 'scripts/', 'packages/'];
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

function isRootOwnedTypeScriptFile(filePath: string, configuredRoots: string[]): boolean {
  return (
    !filePath.includes('/') ||
    hasPrefix(filePath, rootOwnedPrefixes) ||
    configuredRoots.some(
      (root) => root === '.' || filePath === root || filePath.startsWith(`${root}/`),
    )
  );
}

function getConfiguredRoots(repositoryRoot: string): string[] {
  return fs.existsSync(path.join(repositoryRoot, 'architecture/layers.json'))
    ? readLayerConfig(repositoryRoot).layers.flatMap((layer) => layer.roots)
    : [];
}

export function getTrackedTypeScriptFiles(repositoryRoot = repoRoot): string[] {
  const configuredRoots = getConfiguredRoots(repositoryRoot);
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
        isRootOwnedTypeScriptFile(filePath, configuredRoots) &&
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
    // The root project includes dependency declarations; its file list is large.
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
  // Check compiler options and project references without loading their import graphs.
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
  const rootConfigPath = path.join(repositoryRoot, 'tsconfig.json');
  const rootConfig = readProjectConfig(rootConfigPath, repositoryRoot);
  const projectFiles = getProjectFiles(rootConfig, rootConfigPath, repositoryRoot);
  const productProjectFiles = new Map<string, Set<string>>();
  const configuredRoots = getConfiguredRoots(repositoryRoot).filter(
    (root) => !hasPrefix(`${root}/`, rootOwnedPrefixes),
  );
  const visited = new Set([rootConfigPath]);

  function visitReferences(config: ProjectConfig, configPath: string): void {
    for (const reference of config.references ?? []) {
      const referencePath = path.resolve(path.dirname(configPath), reference.path);
      const referencedConfigPath = fs.statSync(referencePath).isDirectory()
        ? path.join(referencePath, 'tsconfig.json')
        : referencePath;
      if (visited.has(referencedConfigPath)) {
        continue;
      }
      visited.add(referencedConfigPath);
      const referencedConfig = readProjectConfig(referencedConfigPath, repositoryRoot);
      const projectDir = normalizePath(
        path.relative(repositoryRoot, path.dirname(referencedConfigPath)),
      );
      if (!projectDir) {
        // Root-level referenced configs can cover product files. A closer
        // referenced project still takes precedence over this fallback.
        for (const file of getProjectFiles(
          referencedConfig,
          referencedConfigPath,
          repositoryRoot,
        )) {
          if (
            file.startsWith('packages/') ||
            (!hasPrefix(file, rootOwnedPrefixes) &&
              configuredRoots.some(
                (root) => root === '.' || root === file || file.startsWith(`${root}/`),
              ))
          ) {
            projectFiles.add(file);
          }
        }
        visitReferences(referencedConfig, referencedConfigPath);
        continue;
      }
      const projectPrefix = `${projectDir}/`;

      // Referenced product projects own only files beneath their own directory.
      // Standard source and tooling directories keep the root compiler requirement.
      if (
        projectPrefix.startsWith('packages/') ||
        (!hasPrefix(projectPrefix, rootOwnedPrefixes) &&
          configuredRoots.some(
            (root) =>
              root === '.' ||
              root.startsWith(projectPrefix) ||
              projectPrefix.startsWith(`${root}/`),
          ))
      ) {
        const ownedFiles = productProjectFiles.get(projectPrefix) ?? new Set<string>();
        for (const filePath of getProjectFiles(
          referencedConfig,
          referencedConfigPath,
          repositoryRoot,
        )) {
          if (filePath.startsWith(projectPrefix)) {
            ownedFiles.add(filePath);
          }
        }
        productProjectFiles.set(projectPrefix, ownedFiles);
      }
      visitReferences(referencedConfig, referencedConfigPath);
    }
  }

  visitReferences(rootConfig, rootConfigPath);
  // Prefer the closest project so a parent cannot mask a child's missing files.
  const productProjects = [...productProjectFiles].sort(([a], [b]) => b.length - a.length);
  return getTrackedTypeScriptFiles(repositoryRoot).filter((filePath) => {
    const owner = productProjects.find(([prefix]) => filePath.startsWith(prefix));
    return !(owner?.[1] ?? projectFiles).has(filePath);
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
