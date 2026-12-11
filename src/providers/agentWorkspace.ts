/**
 * Isolated workspaces for agentic providers (`copy_working_dir`).
 *
 * For each eval step, `promptfoo eval` creates a fresh workspace from the provider's
 * `working_dir`, passes it to the provider as that call's `working_dir`, and removes it once
 * the step's assertions have run. Clean Git repositories are cloned when checkout preserves
 * their files; otherwise the directory is copied. Clones leave the source untouched and record
 * the agent's changes as a diff.
 *
 * A workspace keeps one call from affecting another; it is not a security sandbox.
 */
import { isUtf8 } from 'node:buffer';
import { execFile } from 'node:child_process';
import { constants, type Dirent, lstatSync, realpathSync, rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { onExit } from 'signal-exit';
import cliState from '../cliState';
import logger from '../logger';
import { renderVarsInObject } from '../util/render';
import { resolveAgenticWorkingDir } from './agentic-utils';

import type { VarValue } from '../types/index';

const execFileAsync = promisify(execFile);

export type AgentWorkspaceMode = 'auto' | 'git' | 'copy';

export interface AgentWorkspace {
  /** Directory the agent runs in. */
  readonly dir: string;
  readonly strategy: 'git' | 'copy';
  /**
   * Response metadata describing the workspace, including the agent's diff for git
   * workspaces. `workspaceDiffIncomplete` is set when the diff does not show every change,
   * and `workspaceDiffError` is set instead of the diff when it could not be computed.
   */
  metadata(): Promise<{
    workingDir: string;
    workspaceDiff?: string;
    workspaceDiffIncomplete?: true;
    workspaceDiffError?: string;
  }>;
  /** Delete the workspace. Never throws. */
  remove(): Promise<void>;
}

interface RepositoryState {
  head: string;
  objectsDir: string;
  objectFormat: string;
}

const MAX_DIFF_LENGTH = 100_000;
const MAX_INCOMPLETE_PATHS = 50;
/** The socket Git's built-in fsmonitor daemon keeps in the repository while it runs. */
const FSMONITOR_SOCKET = 'fsmonitor--daemon.ipc';
const MAX_DIFF_ERROR_LENGTH = 300;
const MAX_GIT_BUFFER = 64 * 1024 * 1024;
const MAX_SHARED_INDEX_FILES = 64;
const GIT_TIMEOUT_MS = 30_000;
// Git variables that point a git command at a particular repository, set for example when
// promptfoo runs from a git hook. They are cleared so every command uses the repository
// chosen here (the list `git rev-parse --local-env-vars` prints, plus GIT_ATTR_SOURCE).
const REPOSITORY_ENV_VARS = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_ATTR_SOURCE',
  'GIT_COMMON_DIR',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_DIR',
  'GIT_GRAFT_FILE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_INTERNAL_SUPER_PREFIX',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_REPLACE_REF_BASE',
  'GIT_SHALLOW_FILE',
  'GIT_WORK_TREE',
];
const liveWorkspaces = new Set<string>();
// Pending or failed removals still need synchronous cleanup on exit.
const cleanupRoots = new Set<string>();
let exitCleanupRegistered = false;

/** Clear Git repository selectors from a per-call subprocess environment. */
export function clearRepositoryEnv(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(env)) {
    const canonicalName = process.platform === 'win32' ? name.toUpperCase() : name;
    if (REPOSITORY_ENV_VARS.includes(canonicalName)) {
      delete env[name];
    }
  }
}

/** Parse `copy_working_dir`: `true` picks git or copy automatically. */
export function getCopyWorkingDirMode(value: unknown): AgentWorkspaceMode | undefined {
  if (value === undefined || value === false) {
    return undefined;
  }
  if (value === true) {
    return 'auto';
  }
  if (value === 'git' || value === 'copy') {
    return value;
  }
  throw new Error("copy_working_dir must be true, false, 'git', or 'copy'");
}

/** Whether `dir` is registered. Throws if a registered workspace was deleted or replaced. */
export function isAgentWorkspace(dir: string): boolean {
  const resolved = path.resolve(dir);
  if (!liveWorkspaces.has(resolved)) {
    return false;
  }
  try {
    // The agent can replace the workspace or its parent with a link after its call.
    if (lstatSync(resolved).isDirectory() && realpathSync(resolved) === resolved) {
      return true;
    }
  } catch {
    // A missing managed workspace must not make graders fall back to another directory.
  }
  throw new Error(`copy_working_dir workspace is no longer available or was replaced: ${resolved}`);
}

/**
 * Check a provider call made with `copy_working_dir`. Returns true when the call runs in a
 * workspace, so the provider can skip its response cache. Throws when the call would run in
 * the original `working_dir`, which happens when something other than an eval step calls the
 * provider, such as a multi-turn redteam strategy or a script.
 */
export function assertIsolatedWorkingDir(config: {
  copy_working_dir?: unknown;
  working_dir?: unknown;
}): boolean {
  const mode = getCopyWorkingDirMode(config.copy_working_dir);
  if (typeof config.working_dir === 'string' && isAgentWorkspace(config.working_dir)) {
    return true;
  }
  if (!mode) {
    return false;
  }
  throw new Error(
    'copy_working_dir runs each eval step in a fresh copy of working_dir, which promptfoo eval ' +
      'creates for the step. This call was not made by an eval step, so it would run in ' +
      'working_dir itself and was not made.',
  );
}

async function git(
  args: string[],
  {
    cwd,
    env,
    input,
    signal,
    encoding = 'utf8',
  }: {
    cwd?: string;
    env?: Record<string, string>;
    input?: string;
    signal?: AbortSignal;
    encoding?: BufferEncoding;
  } = {},
): Promise<string> {
  signal?.throwIfAborted();
  const baseEnv = { ...process.env };
  clearRepositoryEnv(baseEnv);
  const command = execFileAsync('git', cwd ? ['-C', cwd, ...args] : args, {
    env: { ...baseEnv, ...env },
    encoding,
    maxBuffer: MAX_GIT_BUFFER,
    timeout: GIT_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    signal,
  });
  if (input !== undefined) {
    // Cancellation can close the pipe while input is still being written.
    command.child.stdin?.on('error', () => {});
    command.child.stdin?.end(input);
  }
  const { stdout } = await command;
  return stdout;
}

/** Rethrow cancellation and Git timeouts, which must not be reported as a problem with the diff. */
function rethrowIfInterrupted(error: unknown, signal?: AbortSignal): void {
  signal?.throwIfAborted();
  if (error instanceof Error && 'killed' in error && error.killed) {
    throw error;
  }
}

/**
 * Return whether Git skipped paths. Even with --ignore-errors, a malformed nested
 * repository can abort the new-file batch (128). Keep the tracked edits already
 * staged by --update; the caller compares the index with the requested paths.
 */
async function addReadablePaths(
  args: string[],
  options: { env: Record<string, string>; input?: string; signal?: AbortSignal },
): Promise<boolean> {
  try {
    await git(args, options);
    return false;
  } catch (error) {
    rethrowIfInterrupted(error, options.signal);
    if (
      error instanceof Error &&
      'code' in error &&
      (error.code === 1 || (options.input !== undefined && error.code === 128))
    ) {
      return true;
    }
    throw error;
  }
}

/**
 * A path as a note shows it. The agent chooses its file names, so a name with more than
 * plain characters is quoted, and inside the quotes everything but letters, digits and
 * printable ASCII is written as its code point. A name can then neither add lines to the
 * diff, nor end the note early, nor reorder the text around it.
 */
function quotePath(file: string): string {
  if (/^[\p{L}\p{N} ._/@+~=-]+$/u.test(file)) {
    return file;
  }
  const escaped = Array.from(file, (char) =>
    /[\p{L}\p{N}\x20-\x7e]/u.test(char) && char !== '"' && char !== '\\'
      ? char
      : `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`,
  ).join('');
  return `"${escaped}"`;
}

/**
 * How a path is asked about with `git check-ignore`, or undefined when it cannot be asked
 * about and counts as not ignored.
 *
 * - A name that starts with a colon would be read as pathspec magic and answered for another
 *   path, so it is asked about as `./name`.
 * - Without matching original bytes, a replacement character may represent invalid text, so
 *   its real name is unknown and could match a rule that the read name does not, or the
 *   other way round. Only the nearest directory above it whose name survived is asked
 *   about: what Git ignores as a directory, it ignores with everything in it.
 */
function toIgnoreQuery(file: string, raw?: string): string | undefined {
  let query = file;
  let lost = Buffer.from(file).toString('latin1') === raw ? -1 : file.indexOf('\uFFFD');
  if (lost !== -1 && raw !== undefined) {
    // A literal replacement character can precede a genuinely lossy component. Keep
    // each ancestor whose original bytes match, rather than stopping at its spelling.
    const rawComponents = raw.split('/');
    let offset = 0;
    for (const [index, component] of file.split('/').entries()) {
      if (Buffer.from(component).toString('latin1') !== rawComponents[index]) {
        lost = offset;
        break;
      }
      offset += component.length + 1;
    }
  }
  if (lost !== -1) {
    const end = file.lastIndexOf('/', lost);
    if (end === -1) {
      return undefined;
    }
    query = file.slice(0, end + 1);
  }
  return query.startsWith(':') ? `./${query}` : query;
}

/** The directories that hold the given paths, at any depth. A path ending with a slash is one. */
function getCoveredDirectories(paths: string[]): Set<string> {
  const covered = new Set<string>();
  for (const file of paths) {
    let slash = file.endsWith('/') ? file.length - 1 : file.lastIndexOf('/');
    while (slash !== -1) {
      const directory = file.slice(0, slash + 1);
      if (covered.has(directory)) {
        break;
      }
      covered.add(directory);
      slash = file.lastIndexOf('/', slash - 1);
    }
  }
  return covered;
}

type WorkspacePath = { file: string; raw: string };

/**
 * Paths in the workspace that Git leaves out of a diff without saying so. Paths use forward
 * slashes, and directories end with one, as in Git's output.
 *
 * - `leftOut`: entries that are neither files, directories nor links, such as FIFOs and
 *   sockets, and directories that cannot be read.
 * - `reserved`: anything called `.git` below the top level. Git never lists what such a
 *   path holds, whether or not it is a repository.
 * - `directories`: every directory that was read. Git lists files, so a directory without
 *   any is found by comparing these with what Git lists.
 *
 * Entries are only listed, never opened. The top-level `.git` is the workspace's own.
 */
async function findPathsGitLeavesOut(
  dir: string,
  signal?: AbortSignal,
  ignoredDirectories: ReadonlySet<string> = new Set(),
  baselinePaths: ReadonlySet<string> = new Set(),
): Promise<{
  leftOut: WorkspacePath[];
  reserved: WorkspacePath[];
  directories: WorkspacePath[];
  populatedDirectories: Set<string>;
  timedOut?: true;
}> {
  const leftOut: WorkspacePath[] = [];
  const omit = (file: string, raw: string, directory = false) =>
    leftOut.push({
      file: directory ? `${file}/` : file,
      raw: directory ? `${raw}/` : raw,
    });
  const reserved: WorkspacePath[] = [];
  const directories: WorkspacePath[] = [];
  const populatedDirectories = new Set<string>();
  // Match Git's per-operation deadline. A pending OS call cannot be interrupted, but no
  // more entries are examined after it returns once this deadline has elapsed.
  const deadline = performance.now() + GIT_TIMEOUT_MS;
  // Latin-1 strings preserve each pathname byte. UTF-8 is used only for display and ignore
  // queries; raw filesystem paths prevent a lossy name from opening a different sibling.
  const baselineDirectories = getCoveredDirectories([...baselinePaths]);
  const displayedBaselineDirectories = new Set(
    [...baselineDirectories].map((directory) => Buffer.from(directory, 'latin1').toString('utf8')),
  );
  const filesystemPath = (display: string, raw: string) =>
    Buffer.from(display).toString('latin1') === raw
      ? path.join(dir, display)
      : Buffer.concat([Buffer.from(`${dir}${path.sep}`), Buffer.from(raw, 'latin1')]);
  const pending = [{ directory: '', rawDirectory: '' }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { directory, rawDirectory } = next;
    signal?.throwIfAborted();
    if (performance.now() >= deadline) {
      return { leftOut, reserved, directories, populatedDirectories, timedOut: true };
    }
    if (ignoredDirectories.has(rawDirectory)) {
      continue;
    }
    try {
      const physicalDirectory = filesystemPath(directory, rawDirectory);
      const canSearch = await fs.access(physicalDirectory, constants.X_OK).then(
        () => true,
        () => false,
      );
      signal?.throwIfAborted();
      if (performance.now() >= deadline) {
        return { leftOut, reserved, directories, populatedDirectories, timedOut: true };
      }
      // Node must retain bytes for its own DT_UNKNOWN lstat fallback, before yielding an
      // entry. The installed Node typings omit opendir's supported Buffer-name option.
      const entries = await fs.opendir(physicalDirectory, {
        encoding: 'buffer' as BufferEncoding,
      });
      if (signal?.aborted || performance.now() >= deadline) {
        // Iteration has not started, so its automatic handle cleanup cannot run yet.
        await entries.close();
        signal?.throwIfAborted();
        return { leftOut, reserved, directories, populatedDirectories, timedOut: true };
      }
      if (directory !== '') {
        directories.push({ file: directory, raw: rawDirectory });
      }
      for await (const entry of entries as unknown as AsyncIterable<Dirent<Buffer>>) {
        signal?.throwIfAborted();
        if (performance.now() >= deadline) {
          return { leftOut, reserved, directories, populatedDirectories, timedOut: true };
        }
        const name = entry.name.toString('utf8');
        const entryPath = `${directory}${name}`;
        const rawEntryPath = `${rawDirectory}${entry.name.toString('latin1')}`;
        if (!canSearch) {
          omit(entryPath, rawEntryPath, entry.isDirectory());
          continue;
        }
        // Not every filesystem reports entry types. Ask using the exact pathname bytes.
        const stat =
          entry.isDirectory() || entry.isFile() || entry.isSymbolicLink()
            ? entry
            : await fs.lstat(filesystemPath(entryPath, rawEntryPath)).catch(() => undefined);
        signal?.throwIfAborted();
        if (performance.now() >= deadline) {
          return { leftOut, reserved, directories, populatedDirectories, timedOut: true };
        }
        if (stat?.isDirectory() && ignoredDirectories.has(`${rawEntryPath}/`)) {
          continue;
        }
        if (
          (Buffer.from(entryPath).toString('latin1') !== rawEntryPath ||
            (stat?.isDirectory() && displayedBaselineDirectories.has(`${entryPath}/`))) &&
          !(stat?.isDirectory()
            ? baselineDirectories.has(`${rawEntryPath}/`)
            : baselinePaths.has(rawEntryPath) && (stat?.isFile() || stat?.isSymbolicLink()))
        ) {
          // Git updates baseline paths by their original bytes. New raw paths and special
          // replacements remain unexamined. A distinct directory with a colliding display
          // name must not borrow the baseline's coverage of its children.
          omit(entryPath, rawEntryPath, stat?.isDirectory());
          continue;
        }
        // Git compares the name without regard to case on file systems that do.
        if (name.toLowerCase() === '.git') {
          const reservedPath = stat?.isDirectory() ? `${entryPath}/` : entryPath;
          if (directory !== '') {
            reserved.push({
              file: reservedPath,
              raw: stat?.isDirectory() ? `${rawEntryPath}/` : rawEntryPath,
            });
          } else if (name !== '.git') {
            // Beside the workspace's own `.git`, on a file system that tells them apart.
            omit(entryPath, rawEntryPath, stat?.isDirectory());
          }
        } else if (stat?.isDirectory()) {
          pending.push({ directory: `${entryPath}/`, rawDirectory: `${rawEntryPath}/` });
        } else if (!stat?.isFile() && !stat?.isSymbolicLink()) {
          omit(entryPath, rawEntryPath);
        } else {
          // Git may precompose names that the filesystem lists as decomposed Unicode.
          // A parent with an observed file is populated regardless of Git's spelling.
          populatedDirectories.add(directory);
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (directory === '') {
        throw error;
      }
      // The directory was just listed, so failure to examine it leaves its contents unknown.
      omit(directory, rawDirectory);
    }
  }
  return { leftOut, reserved, directories, populatedDirectories };
}

class UnsupportedGitAttributesError extends Error {}
class UnsupportedGitSubmoduleError extends Error {}

/**
 * The repository to clone when `source` is the root of a git repository whose working tree
 * matches its current commit. `allowIgnored` also accepts ignored files, which a clone leaves
 * out.
 */
async function getCloneableRepository(
  source: string,
  allowIgnored: boolean,
  signal?: AbortSignal,
): Promise<RepositoryState | undefined> {
  try {
    const [topLevel, objectsDir, infoAttributes, objectFormat, head] = (
      await git(
        [
          'rev-parse',
          '--show-toplevel',
          '--path-format=absolute',
          '--git-path',
          'objects',
          '--git-path',
          'info/attributes',
          '--show-object-format',
          'HEAD',
        ],
        { cwd: source, signal },
      )
    )
      .trim()
      .split('\n');
    if ((await fs.realpath(topLevel)) !== source) {
      return undefined;
    }
    // Older Git silently ignores GIT_ATTR_SOURCE; the equivalent option fails explicitly.
    await git(['--attr-source=' + head, 'check-attr', '-z', 'diff', '--', '.'], {
      cwd: source,
      signal,
    }).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 129) {
        throw new UnsupportedGitAttributesError(
          "copy_working_dir: 'git' requires Git with --attr-source support (2.41 or newer); " +
            "upgrade Git or use 'copy' or true.",
        );
      }
      throw error;
    });
    const trackedEntries = (
      await git(['ls-files', '--stage', '-z'], { cwd: source, signal })
    ).split('\0');
    if (trackedEntries.some((entry) => entry.startsWith('160000 '))) {
      throw new UnsupportedGitSubmoduleError(
        `copy_working_dir does not support git submodules yet: ${source}`,
      );
    }
    if (!allowIgnored) {
      // Cloning loses repository attribute overrides; diffing also ignores configured global ones.
      const configKeys = await git(['config', '--name-only', '--list'], { cwd: source, signal });
      if (
        configKeys.split('\n').includes('core.attributesfile') ||
        (await fs.lstat(infoAttributes).catch(() => undefined))
      ) {
        return undefined;
      }
    }
    const trackedPaths = trackedEntries
      .map((entry) => entry.slice(entry.indexOf('\t') + 1))
      .join('\0');
    const attributes = (
      await git(['check-attr', '-z', '--stdin', 'filter', 'ident', 'working-tree-encoding'], {
        cwd: source,
        input: trackedPaths,
        signal,
      })
    ).split('\0');
    for (let index = 0; index + 2 < attributes.length; index += 3) {
      const attribute = attributes[index + 1];
      const value = attributes[index + 2];
      if (value === 'unspecified' || value === 'unset') {
        continue;
      }
      if (attribute === 'filter') {
        throw new UnsupportedGitAttributesError(
          "copy_working_dir: 'git' does not support tracked Git filter attributes; use 'copy' or true to preserve materialized files.",
        );
      }
      // Ident expansion and encoding conversion can change bytes without dirtying Git status.
      if (!allowIgnored) {
        return undefined;
      }
    }
    if (!allowIgnored) {
      const endings = await git(['ls-files', '--eol', '-z'], { cwd: source, signal });
      if (
        endings.split('\0').some((entry) => {
          const match = /^i\/(\S+)\s+w\/(\S+)\s+attr\/(.*?)\t/.exec(entry);
          if (!match) {
            return false;
          }
          const [, index, working, attributes] = match;
          return (
            index !== working ||
            (attributes.includes('eol=crlf') && (working === 'lf' || working === 'mixed'))
          );
        })
      ) {
        return undefined;
      }
    }
    // --no-optional-locks: a plain status refreshes, and so rewrites, the source's index.
    const status = await git(
      [
        '--no-optional-locks',
        // Compare materialized modes and links even when the source config ignores them.
        ...(process.platform === 'win32' ? [] : ['-c', 'core.filemode=true']),
        '-c',
        'core.symlinks=true',
        'status',
        '--porcelain',
        '--untracked-files=all',
        ...(allowIgnored ? [] : ['--ignored']),
      ],
      { cwd: source, signal },
    );
    if (status.trim()) {
      return undefined;
    }
    // Status does not report files marked assume-unchanged or skip-worktree (which includes
    // a sparse checkout), so they can differ from the commit. `ls-files -v` tags them with a
    // lowercase letter or S.
    const files = await git(['--no-optional-locks', 'ls-files', '-v'], { cwd: source, signal });
    return /^[a-zS]/m.test(files) ? undefined : { head, objectsDir, objectFormat };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Error && 'killed' in error && error.killed) {
      throw error;
    }
    if (
      error instanceof UnsupportedGitSubmoduleError ||
      (allowIgnored && error instanceof UnsupportedGitAttributesError)
    ) {
      throw error;
    }
    // Not a git repository, a repository without commits, or git is not installed.
    return undefined;
  }
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

async function assertCopyable(
  entry: string,
  root: string,
  signal?: AbortSignal,
  destinationRoot = root,
): Promise<boolean> {
  signal?.throwIfAborted();
  const stat = await fs.lstat(entry);
  const destination = path.join(destinationRoot, path.relative(root, entry));
  if (stat.isSymbolicLink()) {
    if (path.basename(entry) === '.git') {
      throw new Error(
        `copy_working_dir cannot copy ${entry}: symbolic .git metadata can share another repository`,
      );
    }
    const target = await fs.readlink(entry);
    if (
      path.isAbsolute(target) ||
      !isInside(root, path.resolve(path.dirname(entry), target)) ||
      !isInside(destinationRoot, path.resolve(path.dirname(destination), target)) ||
      !isInside(root, await fs.realpath(entry))
    ) {
      throw new Error(`copy_working_dir cannot copy ${entry}: it links outside working_dir`);
    }
  } else if (stat.isDirectory() && path.basename(entry) === '.git') {
    const worktree = (
      await git(
        [
          '--git-dir',
          entry,
          'config',
          '--includes',
          '--path',
          '--default',
          '',
          '--get',
          'core.worktree',
        ],
        { signal },
      )
    ).trim();
    if (
      worktree &&
      (path.isAbsolute(worktree) ||
        !isInside(root, path.resolve(entry, worktree)) ||
        !isInside(destinationRoot, path.resolve(destination, worktree)))
    ) {
      throw new Error(
        `copy_working_dir cannot copy ${entry}: core.worktree would point outside the copy. ` +
          'Commit the changes so working_dir is cloned instead.',
      );
    }
    if (await fs.lstat(path.join(entry, 'commondir')).catch(() => undefined)) {
      throw new Error(`copy_working_dir cannot copy ${entry}: it shares a git common directory`);
    }
    if (await fs.lstat(path.join(entry, 'worktrees')).catch(() => undefined)) {
      throw new Error(
        `copy_working_dir cannot copy ${entry}: it contains linked worktree metadata; use a clean clone instead`,
      );
    }
  } else if (stat.isFile() && path.basename(entry) === '.git') {
    // A git worktree or submodule points at another repository, which the copy would share.
    throw new Error(
      `copy_working_dir cannot copy ${entry}: it belongs to a git worktree or submodule, whose ` +
        'repository a copy would share. Commit the changes so working_dir is cloned instead.',
    );
  } else if (!stat.isFile() && !stat.isDirectory()) {
    if (
      stat.isSocket() &&
      path.basename(entry) === FSMONITOR_SOCKET &&
      path.basename(path.dirname(entry)) === '.git'
    ) {
      // The daemon's socket belongs to the source repository's process and Git recreates it
      // on demand. Any other socket, including one in place of Git metadata, is rejected.
      return false;
    }
    throw new Error(`copy_working_dir cannot copy ${entry}: it is not a regular file or directory`);
  }
  return true;
}

function registerExitCleanup(): void {
  if (exitCleanupRegistered) {
    return;
  }
  exitCleanupRegistered = true;
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const existingListeners = new Set(signals.flatMap((signal) => process.rawListeners(signal)));
  // A call still running when the process exits (e.g. after an eval timeout) never reaches
  // its cleanup. `exit` handlers must be synchronous.
  onExit(() => {
    for (const root of cleanupRoots) {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        // Best effort: the process is exiting.
      }
    }
  });
  // Observe the signal before existing once-handlers remove themselves during graceful shutdown.
  for (const signal of signals) {
    for (const listener of process.rawListeners(signal) as NodeJS.SignalsListener[]) {
      if (!existingListeners.has(listener)) {
        process.removeListener(signal, listener);
        process.prependListener(signal, listener);
      }
    }
  }
}

async function copyIndexFile(
  indexPath: string,
  destination: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<number | undefined> {
  signal?.throwIfAborted();
  // A nonblocking open prevents a replacement FIFO from hanging between checking and reading.
  const flags =
    constants.O_RDONLY |
    (process.platform === 'win32' ? 0 : constants.O_NONBLOCK | constants.O_NOFOLLOW);
  if (
    process.platform === 'win32' &&
    (await fs.lstat(indexPath).catch(() => undefined))?.isSymbolicLink()
  ) {
    throw new Error('workspace Git index must not be a symbolic link');
  }
  const index = await fs.open(indexPath, flags).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  });
  if (!index) {
    return undefined;
  }
  try {
    const stat = await index.stat();
    if (!stat.isFile() || stat.size > maxBytes) {
      throw new Error(
        `workspace Git indexes must be regular files totaling at most ${MAX_GIT_BUFFER} bytes`,
      );
    }
    const contents = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < contents.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await index.read(contents, offset, contents.length - offset, offset);
      if (bytesRead === 0) {
        break;
      }
      offset += bytesRead;
    }
    await fs.writeFile(destination, contents.subarray(0, offset));
    return offset;
  } finally {
    await index.close();
  }
}

async function copyWorkspaceIndex(
  dir: string,
  destination: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const gitDir = path.join(dir, '.git');
  // A link in its place would have another repository's index read as the agent's.
  if (!(await fs.lstat(gitDir)).isDirectory()) {
    throw new Error('the workspace .git is not a directory');
  }
  const indexSize = await copyIndexFile(
    path.join(gitDir, 'index'),
    destination,
    MAX_GIT_BUFFER,
    signal,
  );
  if (indexSize === undefined) {
    return false;
  }
  // A split index resolves its shared file beside GIT_INDEX_FILE. Keep the snapshot bounded
  // even when the workspace contains many stale or agent-created shared indexes.
  let remainingBytes = MAX_GIT_BUFFER - indexSize;
  let sharedCount = 0;
  for await (const entry of await fs.opendir(gitDir)) {
    signal?.throwIfAborted();
    if (!/^sharedindex\.(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(entry.name)) {
      continue;
    }
    if (++sharedCount > MAX_SHARED_INDEX_FILES) {
      throw new Error(
        `workspace Git index snapshot exceeds ${MAX_SHARED_INDEX_FILES} shared files`,
      );
    }
    remainingBytes -=
      (await copyIndexFile(
        path.join(gitDir, entry.name),
        path.join(path.dirname(destination), entry.name),
        remainingBytes,
        signal,
      )) ?? 0;
  }
  return true;
}

/**
 * Diff against the cloned commit using a scratch repository. The agent's Git configuration
 * is never loaded, and its index is copied through a checked file handle before Git reads it.
 * User/system filters are disabled; attributes and ignore rules come from the cloned commit.
 */
async function getWorkspaceDiff(
  dir: string,
  repo: RepositoryState,
  signal?: AbortSignal,
): Promise<{ diff: string; incomplete: boolean }> {
  signal?.throwIfAborted();
  if (!isAgentWorkspace(dir)) {
    // Otherwise the diff would copy whatever the link points to into the results.
    throw new Error('the workspace directory was replaced by a link');
  }
  const scratch = await fs.mkdtemp(path.join(path.dirname(dir), 'diff-'));
  try {
    const gitDir = path.join(scratch, 'git');
    const isolatedConfig = {
      // Git for Windows accepts /dev/null, but rejects Node's \\.\nul spelling.
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TEMPLATE_DIR: '',
    };
    await git(['init', '--quiet', '--bare', `--object-format=${repo.objectFormat}`, gitDir], {
      env: isolatedConfig,
      signal,
    });
    await fs.writeFile(path.join(gitDir, 'objects', 'info', 'alternates'), `${repo.objectsDir}\n`);
    const env = {
      ...isolatedConfig,
      GIT_DIR: gitDir,
      GIT_WORK_TREE: dir,
      GIT_ATTR_SOURCE: repo.head,
    };
    await git(['read-tree', repo.head], { env, signal });
    // Check new files against committed ignore rules, not rules the agent can replace.
    const ignoreDir = path.join(scratch, 'ignore');
    await fs.mkdir(ignoreDir);
    const ignoreFiles = await git(['ls-files', '-z', '--', '.gitignore', ':(glob)**/.gitignore'], {
      env,
      signal,
    });
    if (ignoreFiles) {
      await git(['checkout-index', '-z', '--stdin', `--prefix=${ignoreDir}${path.sep}`], {
        env,
        input: ignoreFiles,
        signal,
      });
    }
    const ignoreEnv = { ...env, GIT_WORK_TREE: ignoreDir };
    const copiedIgnoreFiles = new Set(ignoreFiles.split('\0').filter(Boolean));
    const getIgnoredQueries = async (queries: string[]) => {
      const deadline = performance.now() + GIT_TIMEOUT_MS;
      const checkPreparation = () => {
        signal?.throwIfAborted();
        if (performance.now() >= deadline) {
          // Unknown ignore decisions cannot safely make files eligible for staging.
          throw new Error(`workspace ignore preparation exceeded ${GIT_TIMEOUT_MS} ms`);
        }
      };
      const normalized = new Map<string, string>();
      for (const query of queries) {
        checkPreparation();
        if (query.endsWith('/')) {
          // A trailing slash can match `vendor/*` even when `vendor` itself is not ignored.
          // Give Git the directory type instead, keeping all queries on committed rules.
          const directory = query.slice(0, -1);
          const parents = getCoveredDirectories([`${directory.replace(/^\.\//, '')}/`]);
          if ([...parents].some((parent) => copiedIgnoreFiles.has(parent.slice(0, -1)))) {
            // Do not create directories through a copied ignore file or symbolic link.
            continue;
          }
          try {
            await fs.mkdir(path.join(ignoreDir, directory), { recursive: true });
          } catch (error) {
            if (
              error instanceof Error &&
              'code' in error &&
              (error.code === 'EEXIST' || error.code === 'ENOTDIR')
            ) {
              // A filesystem-equivalent spelling can also collide with a copied ignore
              // file. Leave that query unignored rather than discard the readable diff.
              continue;
            }
            throw error;
          }
          checkPreparation();
          normalized.set(query, directory);
        } else {
          normalized.set(query, query);
        }
      }
      checkPreparation();
      if (normalized.size === 0) {
        return new Set<string>();
      }
      const ignored = await git(['check-ignore', '--no-index', '-z', '--stdin'], {
        env: ignoreEnv,
        input: `${[...new Set(normalized.values())].join('\0')}\0`,
        signal,
      }).catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 1) {
          return ''; // check-ignore returns 1 when no paths are ignored.
        }
        throw error;
      });
      const matches = new Set(ignored.split('\0').filter(Boolean));
      return new Set(
        [...normalized].filter(([, query]) => matches.has(query)).map(([query]) => query),
      );
    };
    // Lines appended to the diff when it does not cover everything the agent changed.
    const notes: string[] = [];
    // Include ignored files the agent explicitly added, without loading its Git configuration.
    // Only this step reads the agent's index, so an index that cannot be read (the agent can
    // replace or corrupt it) costs these files, not the whole diff.
    const workspaceIndex = path.join(scratch, 'workspace-index');
    let ignoredTracked = '';
    let rawIgnoredTracked = '';
    try {
      if (!(await copyWorkspaceIndex(dir, workspaceIndex, signal))) {
        // A clone always has an index, so the agent removed it.
        throw new Error('the workspace has no Git index');
      }
      rawIgnoredTracked = await git(
        ['ls-files', '-z', '--cached', '--ignored', '--exclude-standard'],
        { env: { ...ignoreEnv, GIT_INDEX_FILE: workspaceIndex }, signal, encoding: 'latin1' },
      );
      ignoredTracked = Buffer.from(rawIgnoredTracked, 'latin1').toString('utf8');
    } catch (error) {
      rethrowIfInterrupted(error, signal);
      logger.warn(`[copy_working_dir] Could not read the workspace's Git index: ${error}`);
      notes.push(
        "[diff incomplete: the workspace's Git index could not be read, so ignored files the " +
          'agent added to it are not included]',
      );
    }
    const newFiles = new Set<string>();
    // Files in the agent's index that can be neither added nor shown to be gone.
    const unverified: string[] = [];
    for (const file of ignoredTracked.split('\0').filter(Boolean)) {
      const fullPath = path.resolve(dir, file);
      if (!isInside(dir, fullPath)) {
        continue;
      }
      try {
        await fs.lstat(fullPath);
        newFiles.add(file);
      } catch (error) {
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        // The file is gone when it or a directory above it no longer exists. Anything else,
        // such as a directory that cannot be searched, hides whether it is there.
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          unverified.push(file);
        }
      }
    }
    const untrackedPaths = (
      await git(['ls-files', '-z', '--others'], { env, signal, encoding: 'latin1' })
    )
      .split('\0')
      .filter(Boolean)
      .map((raw) => ({ file: Buffer.from(raw, 'latin1').toString('utf8'), raw }));
    const untracked = untrackedPaths.map(({ file }) => file);
    // What the cloned commit tracks. The scratch index holds exactly that at this point.
    const rawBaseline = await git(['ls-files', '-z', '--cached'], {
      env,
      signal,
      encoding: 'latin1',
    });
    const baselinePaths = new Set(rawBaseline.split('\0').filter(Boolean));
    const baseline = Buffer.from(rawBaseline, 'latin1')
      .toString('utf8')
      .split('\0')
      .filter(Boolean);
    // Git can list untracked subtree roots without walking them. Prune only roots ignored
    // by the committed rules, and keep any containing a tracked or explicitly staged path.
    const protectedRawDirectories = getCoveredDirectories(
      [...baselinePaths, ...rawIgnoredTracked.split('\0').filter(Boolean)].map(
        (file) => `${file}/`,
      ),
    );
    const untrackedDirectories = (
      await git(['ls-files', '-z', '--others', '--directory'], { env, signal, encoding: 'latin1' })
    )
      .split('\0')
      .filter((file) => file.endsWith('/') && !protectedRawDirectories.has(file));
    const directoryQueries = new Map(
      untrackedDirectories.map((raw) => {
        const file = Buffer.from(raw, 'latin1').toString('utf8');
        const query = toIgnoreQuery(file, raw);
        return [raw, query];
      }),
    );
    const ignoredDirectoryQueries = await getIgnoredQueries(
      [...new Set(directoryQueries.values())].filter((query) => query !== undefined),
    );
    const ignoredDirectories = new Set(
      untrackedDirectories.filter((file) => {
        const query = directoryQueries.get(file);
        return query !== undefined && ignoredDirectoryQueries.has(query);
      }),
    );
    // Git lists neither special files, nor the contents of directories it cannot read, nor
    // anything below a path called `.git`, nor a directory without files. An agent could
    // keep a change out of the diff with `mkfifo`, `chmod` or `mkdir`, so these are looked
    // for separately and reported below.
    const found = await findPathsGitLeavesOut(dir, signal, ignoredDirectories, baselinePaths);
    if (found.timedOut) {
      notes.push(`[diff incomplete: workspace traversal exceeded ${GIT_TIMEOUT_MS} ms]`);
    }
    let leftOut = found.leftOut.map(({ file }) => file);
    // A reserved path cannot be tracked, so the directory that holds it decides whether it
    // is ignored.
    let reserved = found.reserved.map(({ file, raw }) => {
      const parent = file.slice(0, file.lastIndexOf('/', file.length - 2) + 1);
      const rawParent = raw.slice(0, raw.lastIndexOf('/', raw.length - 2) + 1);
      return {
        file,
        parent,
        query: toIgnoreQuery(file, raw),
        parentQuery: toIgnoreQuery(parent, rawParent),
      };
    });
    // A directory is new and empty when nothing lies in it that the cloned commit tracks,
    // that Git lists as untracked, or that was found above. Git lists a repository as one
    // directory, so what is in it is not looked at. Only the outermost empty directory is
    // reported.
    const covered = getCoveredDirectories([
      ...baseline,
      ...untracked,
      ...leftOut,
      ...found.reserved.map(({ file }) => file),
      ...found.populatedDirectories,
    ]);
    const repositoryRoots = new Set(untracked.filter((file) => file.endsWith('/')));
    const withoutFiles = new Set(
      found.directories
        .filter(
          ({ file }) =>
            !covered.has(file) &&
            ![...getCoveredDirectories([file])].some((parent) => repositoryRoots.has(parent)),
        )
        .map(({ file }) => file),
    );
    if (withoutFiles.size > 0) {
      const deadline = performance.now() + GIT_TIMEOUT_MS;
      const checkDirectoryVerification = () => {
        signal?.throwIfAborted();
        if (performance.now() >= deadline) {
          throw new Error(`workspace directory verification exceeded ${GIT_TIMEOUT_MS} ms`);
        }
      };
      // Git's committed spelling can differ from a decomposing filesystem's spelling
      // even after the last child is deleted. Normalization only selects candidates:
      // the OS must confirm that both paths name the same directory.
      const baselineBySpelling = new Map<string, string[]>();
      for (const raw of getCoveredDirectories([...baselinePaths])) {
        checkDirectoryVerification();
        const file = Buffer.from(raw, 'latin1').toString('utf8');
        if (Buffer.from(file).toString('latin1') !== raw) {
          continue;
        }
        const spelling = file.normalize('NFC');
        const candidates = baselineBySpelling.get(spelling);
        if (candidates) {
          candidates.push(file);
        } else {
          baselineBySpelling.set(spelling, [file]);
        }
      }
      const directoryIdentity = async (file: string) => {
        checkDirectoryVerification();
        // Remove the trailing slash so lstat never treats a symlink as a directory.
        const stat = await fs
          .lstat(path.join(dir, file.slice(0, -1)), { bigint: true })
          .catch(() => undefined);
        checkDirectoryVerification();
        return stat?.isDirectory() && stat.ino !== 0n ? `${stat.dev}:${stat.ino}` : undefined;
      };
      const identitiesBySpelling = new Map<string, Set<string>>();
      for (const { file, raw } of found.directories) {
        checkDirectoryVerification();
        if (!withoutFiles.has(file) || Buffer.from(file).toString('latin1') !== raw) {
          continue;
        }
        const spelling = file.normalize('NFC');
        const candidates = baselineBySpelling.get(spelling);
        if (!candidates) {
          continue;
        }
        let identities = identitiesBySpelling.get(spelling);
        if (!identities) {
          identities = new Set<string>();
          for (const candidate of candidates) {
            const identity = await directoryIdentity(candidate);
            if (identity !== undefined) {
              identities.add(identity);
            }
          }
          identitiesBySpelling.set(spelling, identities);
        }
        const identity = await directoryIdentity(file);
        if (identity !== undefined && identities.has(identity)) {
          withoutFiles.delete(file);
        }
      }
    }
    let emptyDirectories = found.directories
      .filter(
        ({ file }) =>
          withoutFiles.has(file) &&
          !withoutFiles.has(file.slice(0, file.lastIndexOf('/', file.length - 2) + 1)),
      )
      .map(({ file, raw }) => ({ file, query: toIgnoreQuery(file, raw) }));

    // Keep each path's provenance: a valid spelling must not authorize its raw-byte alias.
    const untrackedQueries = untrackedPaths.map(({ file, raw }) => ({
      file,
      query: toIgnoreQuery(file, raw),
    }));
    const omittedQueries = found.leftOut.map(({ file, raw }) => ({
      file,
      raw,
      query: toIgnoreQuery(file, raw),
    }));
    const asked = [
      ...new Set([
        ...untrackedQueries.map(({ query }) => query),
        ...omittedQueries.map(({ query }) => query),
        ...reserved.flatMap(({ query, parentQuery }) => [query, parentQuery]),
        ...emptyDirectories.map(({ query }) => query),
      ]),
    ].filter((query) => query !== undefined);
    const ignoredQueries = await getIgnoredQueries(asked);
    const isIgnored = (query: string | undefined) =>
      query !== undefined && ignoredQueries.has(query);
    for (const { file, query } of untrackedQueries) {
      if (!isIgnored(query)) {
        newFiles.add(file);
      }
    }
    // A rule can name the reserved path itself, such as `**/.git/`, or a directory above it.
    reserved = reserved.filter(
      ({ query, parentQuery }) => !isIgnored(query) && !isIgnored(parentQuery),
    );
    emptyDirectories = emptyDirectories.filter(({ query }) => !isIgnored(query));
    // An ignored path is still part of the diff when the cloned commit tracks it or the agent
    // added it to its index. What replaced a directory, such as a FIFO, stands for the files
    // that were below it.
    leftOut = omittedQueries
      .filter(
        ({ raw, query }) =>
          !isIgnored(query) || protectedRawDirectories.has(raw.endsWith('/') ? raw : `${raw}/`),
      )
      .map(({ file }) => file);
    // Existing files are handled by add --update, including valid UTF-8 names containing
    // the replacement character. The scanner still reports any colliding raw-byte paths.
    const exactIgnoreQueries = new Map<string, string>();
    const explicitlyAdded = new Set(rawIgnoredTracked.split('\0').filter(Boolean));
    for (const file of newFiles) {
      // The traversal reports reserved entries separately. Passing a case
      // variant to git add can discard the entire batch of readable files.
      if (
        /(?:^|\/)\.git(?:\/|$)/i.test(file) ||
        baselinePaths.has(Buffer.from(file).toString('latin1'))
      ) {
        newFiles.delete(file);
      }
    }
    // Git stops altogether at a new file it cannot examine, such as one in a directory that
    // can be listed but not searched. Those are named below instead of being added. Git has
    // just listed them, so one that cannot be found is not gone: its name has bytes that are
    // not valid text and did not survive being read as text.
    const verificationDeadline = performance.now() + GIT_TIMEOUT_MS;
    const checkVerification = () => {
      signal?.throwIfAborted();
      if (performance.now() >= verificationDeadline) {
        throw new Error(`workspace file verification exceeded ${GIT_TIMEOUT_MS} ms`);
      }
    };
    for (const file of newFiles) {
      checkVerification();
      // Valid UTF-8 siblings can still be staged. The byte-aware scanner independently
      // reports any raw path that only happens to share this decoded name.
      const examined = await fs.lstat(path.join(dir, file)).then(
        () => true,
        () => false,
      );
      checkVerification();
      if (!examined) {
        newFiles.delete(file);
        unverified.push(file);
      } else if (
        file.includes('\uFFFD') &&
        !explicitlyAdded.has(Buffer.from(file).toString('latin1'))
      ) {
        // This actual UTF-8 path may be ignored even though its conservative, possibly
        // lossy query was not. Keep raw omission checks separate from this staging decision.
        exactIgnoreQueries.set(file, file.startsWith(':') ? `./${file}` : file);
      }
    }
    if (exactIgnoreQueries.size > 0) {
      const ignored = await getIgnoredQueries([...exactIgnoreQueries.values()]);
      for (const [file, query] of exactIgnoreQueries) {
        if (ignored.has(query)) {
          newFiles.delete(file);
        }
      }
    }
    // The agent controls the workspace, so some paths may be impossible to add: a file it
    // made unreadable, or a repository it created. Add everything else rather than losing
    // the whole diff, and name the skipped paths below.
    // The baseline contains no gitlinks. Update it before staging new repositories, since
    // `git add --update` inspects existing gitlinks using their agent-controlled config.
    let skippedPaths = await addReadablePaths(
      ['-c', 'core.fsmonitor=false', 'add', '--update', '--ignore-errors'],
      { env, signal },
    );
    if (newFiles.size > 0) {
      skippedPaths =
        (await addReadablePaths(
          [
            '--literal-pathspecs',
            'add',
            '--force',
            '--ignore-errors',
            '--pathspec-from-file=-',
            '--pathspec-file-nul',
          ],
          {
            env,
            input: `${[...newFiles].join('\0')}\0`,
            signal,
          },
        )) || skippedPaths;
    }
    // The index entries, as "<mode> <object> <stage>\t<path>".
    const staged = (await git(['ls-files', '-z', '--stage'], { env, signal }))
      .split('\0')
      .filter(Boolean)
      .map((entry) => ({
        isRepository: entry.startsWith('160000 '),
        path: entry.slice(entry.indexOf('\t') + 1),
      }));
    // A repository is reported below as one, so its `.git` needs no entry of its own.
    const repositories = new Set(
      staged.filter((entry) => entry.isRepository).map((entry) => `${entry.path}/`),
    );
    reserved = reserved.filter(
      (entry) => !repositories.has(entry.parent) && !newFiles.has(entry.parent),
    );
    if (
      skippedPaths ||
      leftOut.length + reserved.length + unverified.length + emptyDirectories.length > 0
    ) {
      // Tracked files that still differ from the index are the ones `add --update` skipped.
      // Nested repositories are reported separately; inspecting them would load agent config.
      const notUpdated = skippedPaths
        ? await git(
            ['-c', 'core.fsmonitor=false', 'diff', '--ignore-submodules=all', '--name-only', '-z'],
            { env, signal },
          )
        : '';
      // A new path that is not in the index at all could not be added. Files the cloned
      // commit already tracks are in the index whether or not they changed, so an unchanged
      // one is not reported.
      const indexed = new Set(staged.map((entry) => entry.path));
      const omittedDirectories = new Set(leftOut.filter((file) => file.endsWith('/')));
      const missing = [
        ...new Set([
          // Changes to existing files come first, so they are the last to be cut off.
          ...notUpdated.split('\0').filter(Boolean),
          // An untracked repository is listed as a directory, with a trailing slash.
          ...[...newFiles].filter((file) => !indexed.has(file.replace(/\/$/, ''))),
          // A file below a directory that is reported as unreadable needs no entry of its own.
          ...unverified.filter(
            (file) =>
              ![...getCoveredDirectories([file])].some((parent) => omittedDirectories.has(parent)),
          ),
          ...leftOut,
          ...reserved.map((entry) => entry.file),
          ...emptyDirectories.map(({ file }) => file),
        ]),
      ];
      // Naming the paths keeps a search for a changed file from passing on a partial diff.
      notes.push(
        `[diff incomplete: ${missing.length || 'some'} changed path(s) could not be included` +
          (missing.length > 0
            ? `: ${missing.slice(0, MAX_INCOMPLETE_PATHS).map(quotePath).join(', ')}`
            : '') +
          (missing.length > MAX_INCOMPLETE_PATHS
            ? `, and ${missing.length - MAX_INCOMPLETE_PATHS} more`
            : '') +
          ']',
      );
    }
    // A repository the agent created and committed to is added as a link to its commit. The
    // cloned commit has no such links (see `getCloneableRepository`), so each one hides files.
    const nested = staged.filter((entry) => entry.isRepository).map((entry) => entry.path);
    if (nested.length > 0) {
      notes.push(
        `[diff incomplete: the files of ${nested.length} nested repositor` +
          `${nested.length === 1 ? 'y' : 'ies'} are not included: ` +
          nested.slice(0, MAX_INCOMPLETE_PATHS).map(quotePath).join(', ') +
          (nested.length > MAX_INCOMPLETE_PATHS
            ? `, and ${nested.length - MAX_INCOMPLETE_PATHS} more`
            : '') +
          ']',
      );
    }
    // The diff is read byte for byte first. Git takes a file for text as long as it holds
    // no NUL byte, and a byte that is not valid UTF-8 becomes U+FFFD when it is read as
    // text, so what the file holds could no longer be told from the diff.
    const diffBytes = Buffer.from(
      await git(
        [
          '-c',
          'core.fsmonitor=false',
          'diff',
          '--cached',
          '--no-color',
          '--no-ext-diff',
          '--no-textconv',
          repo.head,
        ],
        { env, signal, encoding: 'latin1' },
      ),
      'latin1',
    );
    // Only whole patch lines carry these markers: content lines have a +, - or space
    // prefix, and Git quotes newlines in filenames. Deletions, pure renames and mode
    // changes fully describe their operation without any new binary bytes to inspect.
    const checkUtf8 = !isUtf8(diffBytes);
    let invalidUtf8 = false;
    let binaryContent = false;
    let deletedFile = false;
    let inHunk = false;
    for (const line of diffBytes.toString('latin1').split('\n')) {
      if (line.startsWith('diff --git ')) {
        deletedFile = false;
        inHunk = false;
      } else if (line.startsWith('deleted file mode ')) {
        deletedFile = true;
      } else if (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(line)) {
        inHunk = true;
      } else if (!deletedFile && /^Binary files .+ differ$/.test(line)) {
        binaryContent = true;
      }
      // Only removed data from a wholly deleted file can be omitted. Headers, added
      // bytes, and context/removals in a surviving file still need faithful decoding.
      if (
        checkUtf8 &&
        !invalidUtf8 &&
        !(deletedFile && inHunk && line.startsWith('-')) &&
        !isUtf8(Buffer.from(line, 'latin1'))
      ) {
        invalidUtf8 = true;
      }
    }
    if (invalidUtf8) {
      notes.push(
        '[diff incomplete: some changed content is not valid UTF-8 and is shown with ' +
          'replacement characters]',
      );
    }
    if (binaryContent) {
      notes.push('[diff incomplete: binary file contents are not included]');
    }
    const patch = diffBytes.toString();
    // Notes contain agent-controlled paths, so they share the patch's output budget.
    const diff =
      notes.length === 0
        ? patch
        : `${patch}${patch && !patch.endsWith('\n') ? '\n' : ''}${notes.join('\n')}`;
    const truncated = diff.length > MAX_DIFF_LENGTH;
    return {
      diff: truncated
        ? `${diff.slice(0, MAX_DIFF_LENGTH)}\n[diff truncated after ${MAX_DIFF_LENGTH} characters]`
        : diff,
      incomplete: truncated || notes.length > 0,
    };
  } finally {
    await fs.rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Create a workspace from `source`, an absolute directory. */
export async function createAgentWorkspace(
  source: string,
  mode: AgentWorkspaceMode = 'auto',
  signal?: AbortSignal,
): Promise<AgentWorkspace> {
  signal?.throwIfAborted();
  const realSource = await fs.realpath(source).catch(() => {
    throw new Error(`copy_working_dir: working_dir does not exist: ${source}`);
  });
  if (!(await fs.stat(realSource)).isDirectory()) {
    throw new Error(`copy_working_dir requires working_dir to be a directory: ${source}`);
  }
  // `auto` clones only when the clone would contain exactly the files in working_dir.
  const repo =
    mode === 'copy' ? undefined : await getCloneableRepository(realSource, mode === 'git', signal);
  if (mode === 'git' && !repo) {
    throw new Error(
      "copy_working_dir: 'git' requires working_dir to be the root of a git repository whose " +
        `files all match its current commit, apart from ignored files: ${source}`,
    );
  }
  if (repo && (await fs.stat(path.join(realSource, '.gitmodules')).catch(() => undefined))) {
    throw new Error(`copy_working_dir does not support git submodules yet: ${source}`);
  }

  const tempDir = await fs.realpath(os.tmpdir());
  const tempParent = isInside(realSource, tempDir) ? path.dirname(realSource) : tempDir;
  if (isInside(realSource, tempParent)) {
    throw new Error(`copy_working_dir cannot create a workspace outside working_dir: ${source}`);
  }
  const root = await fs.realpath(await fs.mkdtemp(path.join(tempParent, 'promptfoo-workspace-')));
  const dir = path.join(root, 'workspace');
  liveWorkspaces.add(dir);
  cleanupRoots.add(root);
  registerExitCleanup();
  const remove = async () => {
    liveWorkspaces.delete(dir);
    try {
      await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
      cleanupRoots.delete(root);
    } catch (error) {
      logger.warn(`[copy_working_dir] Could not remove workspace ${root}: ${error}`);
    }
  };

  try {
    if (repo) {
      await git(
        ['clone', '--quiet', '--shared', '--no-checkout', '--origin', 'origin', realSource, dir],
        {
          signal,
        },
      );
      await git(
        [
          '-c',
          'core.autocrlf=false',
          '-c',
          'core.eol=lf',
          '-c',
          'core.symlinks=true',
          'checkout',
          '--quiet',
          '--detach',
          repo.head,
        ],
        { cwd: dir, signal },
      );
      // Without a remote, a push from the agent cannot reach the source repository.
      await git(['remote', 'remove', 'origin'], { cwd: dir, signal });
      // Check links after checkout: ignored targets may exist only in the source repository.
      const trackedFiles = await git(['ls-files', '--stage', '-z'], { cwd: dir, signal });
      for (const entry of trackedFiles.split('\0')) {
        if (entry.startsWith('120000 ')) {
          await assertCopyable(path.join(dir, entry.slice(entry.indexOf('\t') + 1)), dir, signal);
        }
      }
    } else {
      await fs.cp(realSource, dir, {
        recursive: true,
        // Otherwise fs.cp rewrites relative links to absolute links into the source.
        verbatimSymlinks: true,
        errorOnExist: true,
        force: false,
        filter: (entry) => assertCopyable(entry, realSource, signal, dir),
      });
    }
  } catch (error) {
    await remove();
    throw error;
  }

  return {
    dir,
    strategy: repo ? 'git' : 'copy',
    remove,
    async metadata() {
      if (!repo) {
        return { workingDir: dir };
      }
      try {
        const { diff, incomplete } = await getWorkspaceDiff(dir, repo, signal);
        return {
          workingDir: dir,
          workspaceDiff: diff,
          // The notes in the diff are for readers. This flag lets an assertion reject a diff
          // that does not show every change without parsing them.
          ...(incomplete && { workspaceDiffIncomplete: true as const }),
        };
      } catch (error) {
        rethrowIfInterrupted(error, signal);
        logger.warn(`[copy_working_dir] Could not compute the workspace diff: ${error}`);
        // Report the failure so an assertion on the diff cannot mistake it for "no changes".
        return {
          workingDir: dir,
          workspaceDiffError: (error instanceof Error ? error.message : String(error))
            .split('\n')[0]
            .slice(0, MAX_DIFF_ERROR_LENGTH),
        };
      }
    },
  };
}

/**
 * Create the workspace for one eval step when `config`, a provider config merged with its
 * prompt config, sets `copy_working_dir`.
 */
export async function createAgentWorkspaceForConfig(
  config: { copy_working_dir?: unknown; working_dir?: unknown } | undefined,
  vars?: Record<string, VarValue>,
  signal?: AbortSignal,
): Promise<AgentWorkspace | undefined> {
  const mode = getCopyWorkingDirMode(config?.copy_working_dir);
  if (!mode) {
    return undefined;
  }
  const workingDir = renderVarsInObject(config?.working_dir, vars);
  if (typeof workingDir !== 'string' || !workingDir) {
    throw new Error('copy_working_dir requires working_dir');
  }
  return createAgentWorkspace(
    resolveAgenticWorkingDir(workingDir, cliState.basePath) as string,
    mode,
    signal,
  );
}
