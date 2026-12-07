import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../../src/cliState';
import {
  type AgentWorkspace,
  assertIsolatedWorkingDir,
  clearRepositoryEnv,
  createAgentWorkspace,
  createAgentWorkspaceForConfig,
  isAgentWorkspace,
} from '../../src/providers/agentWorkspace';
import { mockProcessEnv } from '../util/utils';

const posix = it.runIf(process.platform !== 'win32');

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-C',
      cwd,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'maintenance.auto=false',
      ...args,
    ],
    { encoding: 'utf8' },
  ).trim();
}

function read(dir: string, name: string) {
  return fs.readFileSync(path.join(dir, name), 'utf8');
}

function listFiles(dir: string): string[] {
  return fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort();
}

function write(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** A committed repository with README.md and src/app.txt. */
function makeRepository(dir: string, files: Record<string, string> = {}) {
  write(path.join(dir, 'README.md'), 'original\n');
  write(path.join(dir, 'src', 'app.txt'), 'app\n');
  for (const [name, content] of Object.entries(files)) {
    write(path.join(dir, name), content);
  }
  git(dir, 'init', '-q');
  commit(dir);
}

function commit(dir: string) {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'fixture');
}

describe('clearRepositoryEnv', () => {
  it.each(['win32', 'linux'])(
    'matches repository selectors using %s environment rules',
    (platform) => {
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      try {
        const env = {
          GIT_DIR: 'repository',
          git_work_tree: 'source',
          Git_Index_File: 'index',
          GIT_SSH_COMMAND: 'ssh',
        };
        clearRepositoryEnv(env);
        expect(env).toEqual(
          platform === 'win32'
            ? { GIT_SSH_COMMAND: 'ssh' }
            : { git_work_tree: 'source', Git_Index_File: 'index', GIT_SSH_COMMAND: 'ssh' },
        );
      } finally {
        Object.defineProperty(process, 'platform', originalPlatform);
      }
    },
  );
});

describe('agent workspaces', () => {
  let root: string;
  let workspaces: AgentWorkspace[];

  function repository(files?: Record<string, string>) {
    const dir = path.join(root, 'repo');
    makeRepository(dir, files);
    return dir;
  }

  function globalGitConfig(content: string) {
    const file = path.join(root, 'global.gitconfig');
    write(file, content);
    onTestFinished(mockProcessEnv({ GIT_CONFIG_GLOBAL: file }));
  }

  let restoreBasePath: string | undefined;

  const create = async (...args: Parameters<typeof createAgentWorkspace>) => {
    const workspace = await createAgentWorkspace(...args);
    workspaces.push(workspace);
    return workspace;
  };

  async function configured(
    working_dir: string,
    copy_working_dir: true | 'git' | 'copy',
    vars?: Record<string, string>,
  ) {
    const workspace = await createAgentWorkspaceForConfig({ working_dir, copy_working_dir }, vars);
    if (!workspace) {
      throw new Error('Expected a workspace for ' + working_dir);
    }
    workspaces.push(workspace);
    return workspace;
  }

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-workspace-test-')));
    workspaces = [];
    restoreBasePath = cliState.basePath;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(workspaces.map((workspace) => workspace.remove()));
    cliState.basePath = restoreBasePath;
    fs.rmSync(root, { recursive: true, force: true });
  });

  describe('process cleanup', () => {
    posix.each([
      ['SIGINT', 'none', ''],
      ['SIGTERM', 'observers', 'before,after,'],
      ['SIGINT', 'before', 'handled,'],
      ['SIGTERM', 'consume', 'handled,'],
      ['SIGINT', 'after', 'handled,'],
      ['SIGTERM', 'removed', ''],
      ['SIGINT', 'removal-pending', 'removing,'],
      ['SIGTERM', 'removal-failed', 'removing,'],
    ] as const)('cleans up on %s with handler %s', (signal, handler, expected) => {
      const source = path.join(root, 'source');
      const tempDir = path.join(root, 'workspaces');
      const events = path.join(root, 'events');
      write(path.join(source, 'fixture.txt'), 'original\n');
      fs.mkdirSync(tempDir);
      write(events, '');

      const moduleUrl = new URL('../../src/providers/agentWorkspace.ts', import.meta.url).href;
      const script = `
        import assert from 'node:assert/strict';
        import fs from 'node:fs';
        import fsPromises from 'node:fs/promises';
        import path from 'node:path';
        import { onExit } from 'signal-exit';
        const { createAgentWorkspace, isAgentWorkspace } = await import(${JSON.stringify(moduleUrl)});
        const [source, tempDir, events, signal, handler] = process.argv.slice(1);
        process.env.TMPDIR = tempDir;
        const sendSignal = () => process.kill(process.pid, signal);
        const record = event => fs.appendFileSync(events, event + ',');
        const signalAgain = event => setImmediate(() => {
          assert.ok(fs.existsSync(dir));
          record(event);
          sendSignal();
        });
        const handleSignal = () => {
          if (handler === 'consume') {
            signalAgain('handled');
          } else {
            assert.ok(fs.existsSync(dir));
            record('handled');
            setImmediate(() => process.exit(42));
          }
        };
        if (handler === 'before' || handler === 'consume') process.once(signal, handleSignal);
        if (handler === 'observers') onExit(() => record('before'));

        const workspace = await createAgentWorkspace(source, 'copy');
        const { dir } = workspace;
        assert.ok(fs.existsSync(dir));
        assert.ok(dir.startsWith(tempDir + path.sep));

        if (handler === 'after') process.once(signal, handleSignal);
        if (handler === 'observers') onExit(() => record('after'));
        if (handler === 'removed') {
          await workspace.remove();
          assert.ok(!fs.existsSync(dir));
          fs.writeFileSync(path.dirname(dir), 'replacement');
        }
        if (handler.startsWith('removal-')) {
          fsPromises.rm = async () => {
            if (handler === 'removal-failed') throw new Error('simulated cleanup failure');
            await new Promise(() => {});
          };
          process.once(signal, async () => {
            const removal = workspace.remove();
            if (handler === 'removal-failed') await removal;
            assert.equal(isAgentWorkspace(dir), false);
            signalAgain('removing');
          });
        }
        setInterval(() => {}, 1000);
        sendSignal();
      `;

      const child = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          script,
          source,
          tempDir,
          events,
          signal,
          handler,
        ],
        {
          env: {
            ...process.env,
            PROMPTFOO_CONFIG_DIR: path.join(root, 'config'),
            PROMPTFOO_DISABLE_TELEMETRY: 'true',
          },
          encoding: 'utf8',
          timeout: 30_000,
          killSignal: 'SIGKILL',
        },
      );
      const customExit = handler === 'before' || handler === 'after';
      expect(child.error).toBeUndefined();
      expect([child.status, child.signal], child.stderr).toEqual(
        customExit ? [42, null] : [null, signal],
      );
      expect(fs.readFileSync(events, 'utf8')).toBe(expected);
      const remaining = fs.readdirSync(tempDir);
      if (handler === 'removed') {
        expect(remaining).toHaveLength(1);
        expect(fs.readFileSync(path.join(tempDir, remaining[0]), 'utf8')).toBe('replacement');
      } else {
        expect(remaining).toEqual([]);
      }
      expect(read(source, 'fixture.txt')).toBe('original\n');
    });
  });

  describe('git repositories', () => {
    posix('copies when Git cannot pin attributes and rejects explicit git mode', async () => {
      const source = repository({ 'app.ts': 'const value = 1;\n' });
      const actualGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      const bin = path.join(root, 'bin');
      const wrapper = path.join(bin, 'git');
      write(
        wrapper,
        [
          `#!${process.execPath}`,
          "const { spawnSync } = require('node:child_process');",
          'const args = process.argv.slice(2);',
          // Git before 2.41 ignores the environment variable and rejects the option.
          "if (args.some((arg) => arg.startsWith('--attr-source='))) { process.exit(129); }",
          'const { GIT_ATTR_SOURCE, ...env } = process.env;',
          `const result = spawnSync(${JSON.stringify(actualGit)}, args, { env, stdio: 'inherit' });`,
          'process.exit(result.status ?? 1);',
        ].join('\n'),
      );
      fs.chmodSync(wrapper, 0o755);
      onTestFinished(mockProcessEnv({ PATH: `${bin}${path.delimiter}${process.env.PATH}` }));
      const workspace = await create(source);
      write(path.join(workspace.dir, '.gitattributes'), '*.ts -diff\n');
      write(path.join(workspace.dir, 'app.ts'), 'const value = 2;\n');

      expect(workspace.strategy).toBe('copy');
      expect(await workspace.metadata()).toEqual({ workingDir: workspace.dir });
      await expect(create(source, 'git')).rejects.toThrow(
        'requires Git with --attr-source support',
      );
      expect(read(source, 'app.ts')).toBe('const value = 1;\n');
      expect(fs.existsSync(path.join(source, '.gitattributes'))).toBe(false);
    });

    it('records code changes when the agent marks them as binary in attributes', async () => {
      const source = repository({ 'app.ts': 'const value = 1;\n' });
      const workspace = await create(source, 'git');
      write(path.join(workspace.dir, '.gitattributes'), '*.ts -diff\n');
      write(path.join(workspace.dir, 'app.ts'), 'const value = 2;\n');

      const { workspaceDiff } = await workspace.metadata();

      expect(workspaceDiff).toContain('-const value = 1;');
      expect(workspaceDiff).toContain('+const value = 2;');
      expect(workspaceDiff).not.toContain('Binary files');
      expect(read(source, 'app.ts')).toBe('const value = 1;\n');
    });

    it('keeps the workspace and diff scratch outside a source-local temp directory', async () => {
      const source = repository();
      const tempDir = path.join(source, '.tmp');
      fs.mkdirSync(tempDir);
      const sourceFiles = listFiles(source);
      vi.spyOn(os, 'tmpdir').mockReturnValue(tempDir);
      const workspace = await create(source, 'git');
      write(path.join(workspace.dir, 'README.md'), 'changed\n');

      expect((await workspace.metadata()).workspaceDiff).toContain('+changed');
      expect(listFiles(source)).toEqual(sourceFiles);
      expect(read(source, 'README.md')).toBe('original\n');
      await workspace.remove();
      expect(fs.existsSync(path.dirname(workspace.dir))).toBe(false);
    });

    posix(
      'cancels a Git command blocked on a source index without falling back to copying',
      async () => {
        const source = repository();
        const index = path.join(source, '.git', 'index');
        fs.unlinkSync(index);
        execFileSync('mkfifo', [index]);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 100);
        try {
          await expect(create(source, 'auto', controller.signal)).rejects.toMatchObject({
            name: 'AbortError',
          });
        } finally {
          clearTimeout(timer);
        }
      },
    );

    it('propagates cancellation when computing metadata', async () => {
      const source = repository();
      const controller = new AbortController();
      const workspace = await create(source, 'git', controller.signal);
      controller.abort();

      await expect(workspace.metadata()).rejects.toMatchObject({ name: 'AbortError' });
    });

    posix('does not let an agent-controlled FIFO index block metadata or cleanup', async () => {
      const source = repository();
      const workspace = await create(source);
      const index = path.join(workspace.dir, '.git', 'index');
      fs.unlinkSync(index);
      execFileSync('mkfifo', [index]);

      expect(await workspace.metadata()).toEqual({ workingDir: workspace.dir });
      await workspace.remove();
      expect(fs.existsSync(workspace.dir)).toBe(false);
    });

    it('rejects an oversized agent-controlled index before reading it', async () => {
      const source = repository();
      const workspace = await create(source);
      // Pad with an optional Git index extension followed by a zero checksum (index.skipHash).
      // Git would reject raw trailing zeros even if the workspace size guard were missing.
      const index = path.join(workspace.dir, '.git', 'index');
      const hashBytes = git(workspace.dir, 'rev-parse', 'HEAD').length / 2;
      const padding = 64 * 1024 * 1024;
      const header = Buffer.alloc(8);
      header.write('TEST');
      header.writeUInt32BE(padding, 4);
      fs.truncateSync(index, fs.statSync(index).size - hashBytes);
      fs.appendFileSync(index, header);
      fs.truncateSync(index, fs.statSync(index).size + padding + hashBytes);
      expect(git(workspace.dir, 'ls-files')).toContain('README.md');

      expect(await workspace.metadata()).toEqual({ workingDir: workspace.dir });
    });

    it.each([
      { format: 'sha256', defaultHash: 'sha1', configuration: 'agent' },
      { format: 'sha1', defaultHash: 'sha256', configuration: 'global' },
    ])(
      'diffs a $format split index enabled by $configuration when Git defaults to $defaultHash',
      async ({ format, defaultHash, configuration }) => {
        const source = path.join(root, 'repo');
        fs.mkdirSync(source);
        git(source, 'init', '-q', '--object-format=' + format);
        makeRepository(source, { '.gitignore': '*.snap\n' });
        const file = path.join(root, 'global.gitconfig');
        write(file, configuration === 'global' ? '[core]\n splitIndex = true\n' : '');
        onTestFinished(mockProcessEnv({ GIT_DEFAULT_HASH: defaultHash, GIT_CONFIG_GLOBAL: file }));
        const workspace = await create(source);
        if (configuration === 'agent') {
          git(workspace.dir, 'update-index', '--split-index');
        }
        write(path.join(workspace.dir, 'README.md'), 'changed\n');
        write(path.join(workspace.dir, 'added.snap'), 'new snapshot\n');
        git(workspace.dir, 'add', '-f', 'added.snap');
        expect(fs.readdirSync(path.join(workspace.dir, '.git'))).toEqual(
          expect.arrayContaining([expect.stringMatching(/^sharedindex\.[a-f0-9]+$/)]),
        );

        const { workspaceDiff } = await workspace.metadata();

        expect(workspaceDiff).toContain('+changed');
        expect(workspaceDiff).toContain('+++ b/added.snap');
        expect(workspaceDiff).toContain('+new snapshot');
        expect(git(source, 'status', '--porcelain')).toBe('');
      },
    );

    posix.each(['link', 'fifo'])('rejects a shared index replaced with a %s', async (kind) => {
      const source = repository();
      const workspace = await create(source);
      git(workspace.dir, 'update-index', '--split-index');
      const gitDir = path.join(workspace.dir, '.git');
      const name = fs.readdirSync(gitDir).find((file) => file.startsWith('sharedindex.'))!;
      const sharedIndex = path.join(gitDir, name);
      const original = path.join(root, 'original-index');
      fs.renameSync(sharedIndex, original);
      if (kind === 'link') {
        fs.symlinkSync(original, sharedIndex);
      } else {
        execFileSync('mkfifo', [sharedIndex]);
      }

      expect(await workspace.metadata()).toEqual({ workingDir: workspace.dir });
    });

    it('bounds the total size of copied shared indexes', async () => {
      const source = repository();
      const workspace = await create(source);
      for (const hash of ['a', 'b']) {
        const file = path.join(workspace.dir, '.git', `sharedindex.${hash.repeat(40)}`);
        write(file, '');
        fs.truncateSync(file, 33 * 1024 * 1024);
      }

      expect(await workspace.metadata()).toEqual({ workingDir: workspace.dir });
    });

    it('bounds the number of copied shared indexes', async () => {
      const source = repository();
      const workspace = await create(source);
      for (let index = 0; index < 65; index++) {
        write(
          path.join(workspace.dir, '.git', `sharedindex.${index.toString(16).padStart(40, '0')}`),
          '',
        );
      }

      expect(await workspace.metadata()).toEqual({ workingDir: workspace.dir });
    });

    it('copies filtered tracked files and rejects explicit git mode', async () => {
      const source = path.join(root, 'repo');
      const filter = path.join(root, 'filter.cjs');
      const marker = path.join(root, 'filter-ran');
      write(
        filter,
        [
          `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`,
          "let data = ''; process.stdin.on('data', chunk => data += chunk);",
          "process.stdin.on('end', () => process.stdout.write(process.argv[2] === 'clean' ? data.replaceAll('MATERIALIZED', 'CANONICAL') : data.replaceAll('CANONICAL', 'MATERIALIZED')));",
        ].join('\n'),
      );
      const configFile = path.join(root, 'global.gitconfig');
      const command = `node "${filter.split(path.sep).join('/')}"`;
      write(
        configFile,
        `[filter "review"]\n clean = ${command} clean\n smudge = ${command} smudge\n`,
      );
      onTestFinished(mockProcessEnv({ GIT_CONFIG_GLOBAL: configFile }));
      makeRepository(source, {
        '.gitattributes': '*.txt filter=review\n',
        'report data.txt': 'MATERIALIZED\n',
      });
      expect(git(source, 'show', 'HEAD:report data.txt')).toBe('CANONICAL');
      fs.rmSync(marker);

      const workspace = await create(source);

      expect(workspace.strategy).toBe('copy');
      expect(read(workspace.dir, 'report data.txt')).toBe('MATERIALIZED\n');
      expect(await workspace.metadata()).toEqual({ workingDir: workspace.dir });
      await expect(create(source, 'git')).rejects.toThrow('tracked Git filter attributes');
      expect(fs.existsSync(marker)).toBe(false);
    });

    it('copies ident fixtures without expanding their contents in automatic mode', async () => {
      const source = repository({ '.gitattributes': '*.txt ident\n', 'fixture.txt': '$Id$\n' });
      expect(git(source, 'status', '--porcelain')).toBe('');

      const workspace = await create(source);

      expect(workspace.strategy).toBe('copy');
      expect(read(workspace.dir, 'fixture.txt')).toBe('$Id$\n');
      const clone = await create(source, 'git');
      expect(clone.strategy).toBe('git');
      expect(read(clone.dir, 'fixture.txt')).toMatch(/^\$Id: /);
    });

    it.each(['.gitattributes', '.git/info/attributes'])(
      'copies encoded fixture bytes with attributes in %s',
      async (attributePath) => {
        const source = repository();
        write(path.join(source, attributePath), '*.txt working-tree-encoding=ISO-8859-1\n');
        const contents = Buffer.from('caf\xe9\n', 'latin1');
        fs.writeFileSync(path.join(source, 'fixture.txt'), contents);
        commit(source);
        expect(git(source, 'status', '--porcelain')).toBe('');

        const workspace = await create(source);

        expect(workspace.strategy).toBe('copy');
        expect(fs.readFileSync(path.join(workspace.dir, 'fixture.txt'))).toEqual(contents);
        const clone = await create(source, 'git');
        expect(clone.strategy).toBe('git');
        expect(fs.readFileSync(path.join(clone.dir, 'fixture.txt'))).toEqual(
          attributePath === '.gitattributes' ? contents : Buffer.from('caf\u00e9\n'),
        );
      },
    );

    it.each([
      ['ident', '-ident'],
      ['text eol=crlf', 'text eol=lf'],
    ])('copies files when repository attributes override %s', async (tracked, override) => {
      const source = repository({
        '.gitattributes': `*.txt ${tracked}\n`,
        'fixture.txt': '$Id$\n',
      });
      write(path.join(source, '.git/info/attributes'), `*.txt ${override}\n`);
      expect(git(source, 'status', '--porcelain')).toBe('');

      const workspace = await create(source);

      expect(workspace.strategy).toBe('copy');
      expect(read(workspace.dir, 'fixture.txt')).toBe('$Id$\n');
      const clone = await create(source, 'git');
      expect(clone.strategy).toBe('git');
      expect(read(clone.dir, 'fixture.txt')).not.toBe('$Id$\n');
    });

    it.each([false, true])(
      'copies files when core.attributesFile overrides global attributes (empty: %s)',
      async (empty) => {
        const source = repository({ 'fixture.txt': '$Id$\n' });
        const configFile = path.join(root, 'global.gitconfig');
        const globalAttributes = path.join(root, 'global.attributes');
        const localAttributes = path.join(root, 'local.attributes');
        write(configFile, '');
        write(globalAttributes, '*.txt text eol=crlf\n');
        write(localAttributes, '*.txt text eol=lf\n');
        git(source, 'config', '--file', configFile, 'core.attributesFile', globalAttributes);
        git(source, 'config', 'core.attributesFile', empty ? '' : localAttributes);
        onTestFinished(mockProcessEnv({ GIT_CONFIG_GLOBAL: configFile }));
        expect(git(source, 'status', '--porcelain')).toBe('');

        const workspace = await create(source);

        expect(workspace.strategy).toBe('copy');
        expect(read(workspace.dir, 'fixture.txt')).toBe('$Id$\n');
        const clone = await create(source, 'git');
        expect(clone.strategy).toBe('git');
        expect(read(clone.dir, 'fixture.txt')).toBe('$Id$\r\n');
      },
    );

    it('clones with shared default attributes and explicitly unset checkout transformations', async () => {
      const configHome = path.join(root, 'config');
      write(path.join(configHome, 'git/attributes'), '*.txt text eol=lf\n');
      globalGitConfig('');
      onTestFinished(mockProcessEnv({ XDG_CONFIG_HOME: configHome }));
      const source = repository({
        '.gitattributes': '*.txt -filter -ident -working-tree-encoding\n',
        'fixture.txt': '$Id$\n',
      });

      const workspace = await create(source);

      expect(workspace.strategy).toBe('git');
      expect(read(workspace.dir, 'fixture.txt')).toBe('$Id$\n');
      expect((await workspace.metadata()).workspaceDiff).toBe('');
    });

    it('includes force-added staged and committed files while excluding untracked ignored files', async () => {
      const source = repository({ '.gitignore': '*.snap\n' });
      const workspace = await create(source);
      write(path.join(workspace.dir, 'committed file.snap'), 'committed snapshot\n');
      git(workspace.dir, 'add', '-f', 'committed file.snap');
      git(workspace.dir, 'commit', '-q', '-m', 'agent snapshot');
      write(path.join(workspace.dir, 'staged file.snap'), 'staged snapshot\n');
      git(workspace.dir, 'add', '-f', 'staged file.snap');
      write(path.join(workspace.dir, 'untracked.snap'), 'excluded\n');
      write(path.join(workspace.dir, '.gitignore'), '*\n');

      const { workspaceDiff } = await workspace.metadata();
      expect(workspaceDiff).toContain('+++ b/committed file.snap');
      expect(workspaceDiff).toContain('+committed snapshot');
      expect(workspaceDiff).toContain('+++ b/staged file.snap');
      expect(workspaceDiff).toContain('+staged snapshot');
      expect(workspaceDiff).not.toContain('untracked.snap');
      expect(fs.existsSync(path.join(source, 'committed file.snap'))).toBe(false);
      expect(fs.existsSync(path.join(source, 'staged file.snap'))).toBe(false);
    });

    it('records new files when the agent creates an ignore-all file', async () => {
      const source = repository();
      const workspace = await create(source);
      write(path.join(workspace.dir, '.gitignore'), '*\n');
      write(path.join(workspace.dir, 'new.ts'), 'export const changed = true;\n');
      const indexBefore = fs.readFileSync(path.join(workspace.dir, '.git/index'));

      const { workspaceDiff } = await workspace.metadata();

      expect(workspaceDiff).toContain('+++ b/.gitignore');
      expect(workspaceDiff).toContain('+export const changed = true;');
      expect(fs.readFileSync(path.join(workspace.dir, '.git/index'))).toEqual(indexBefore);
      expect(read(workspace.dir, '.gitignore')).toBe('*\n');
      expect(fs.existsSync(path.join(source, '.gitignore'))).toBe(false);
      expect(fs.existsSync(path.join(source, 'new.ts'))).toBe(false);
    });

    it('uses committed ignore rules when the agent changes the root rules and deletes the nested ones', async () => {
      const source = repository({
        '.gitignore': '*.snap\nbuild/\n',
        'src/.gitignore': '/secret.ts\n*.tmp\n!keep.tmp\n',
      });
      const workspace = await create(source);
      write(path.join(workspace.dir, '.gitignore'), '*\n');
      fs.rmSync(path.join(workspace.dir, 'src/.gitignore'));
      for (const [file, contents] of Object.entries({
        'new.ts': 'new root code\n',
        'src/new.ts': 'new nested code\n',
        'src/keep.tmp': 'allowed exception\n',
        'src/subdir/secret.ts': 'anchored pattern allows this\n',
        'untracked.snap': 'excluded artifact\n',
        'build/output.js': 'excluded artifact\n',
        'src/secret.ts': 'excluded artifact\n',
        'src/untracked.tmp': 'excluded artifact\n',
      })) {
        write(path.join(workspace.dir, file), contents);
      }
      const indexBefore = fs.readFileSync(path.join(workspace.dir, '.git/index'));

      const { workspaceDiff } = await workspace.metadata();

      expect(workspaceDiff).toContain('+new root code');
      expect(workspaceDiff).toContain('+new nested code');
      expect(workspaceDiff).toContain('+allowed exception');
      expect(workspaceDiff).toContain('+anchored pattern allows this');
      expect(workspaceDiff).not.toContain('excluded artifact');
      expect(fs.readFileSync(path.join(workspace.dir, '.git/index'))).toEqual(indexBefore);
      expect(read(source, '.gitignore')).toBe('*.snap\nbuild/\n');
      expect(fs.existsSync(path.join(source, 'new.ts'))).toBe(false);
    });

    it('keeps an unchanged clone diff empty with global CRLF conversion enabled', async () => {
      const source = repository();
      globalGitConfig('[core]\n\tautocrlf = true\n');
      const workspace = await create(source);
      expect(workspace.strategy).toBe('git');
      expect((await workspace.metadata()).workspaceDiff).toBe('');
    });

    it('copies materialized CRLF files in automatic mode', async () => {
      const source = repository();
      git(source, 'config', 'core.autocrlf', 'true');
      fs.unlinkSync(path.join(source, 'README.md'));
      git(source, 'checkout-index', '--force', '--index', '--all');
      expect(git(source, 'status', '--porcelain')).toBe('');

      const workspace = await create(source);

      expect(workspace.strategy).toBe('copy');
      expect(read(workspace.dir, 'README.md')).toBe('original\r\n');
      expect(await workspace.metadata()).toEqual({ workingDir: workspace.dir });
    });

    posix.each([
      [0o644, 0o755],
      [0o755, 0o644],
    ])(
      'keeps the materialized mode when core.filemode=false hides a change from %i to %i',
      async (before, after) => {
        const source = repository();
        const file = path.join(source, 'run.sh');
        write(file, '#!/bin/sh\nexit 0\n');
        fs.chmodSync(file, before);
        commit(source);
        git(source, 'config', 'core.filemode', 'false');

        const clean = await create(source);
        expect(clean.strategy).toBe('git');
        expect(fs.statSync(path.join(clean.dir, 'run.sh')).mode & 0o100).toBe(before & 0o100);

        fs.chmodSync(file, after);
        expect(git(source, 'status', '--porcelain')).toBe('');
        const workspace = await create(source);
        expect(workspace.strategy).toBe('copy');
        expect(fs.statSync(path.join(workspace.dir, 'run.sh')).mode & 0o777).toBe(after);
        await expect(create(source, 'git')).rejects.toThrow('files all match its current commit');
      },
    );

    it('copies LF files that attributes would convert to CRLF during checkout', async () => {
      const source = repository({ '.gitattributes': '*.txt text eol=crlf\n' });
      expect(git(source, 'status', '--porcelain')).toBe('');

      const workspace = await create(source);

      expect(workspace.strategy).toBe('copy');
      expect(read(workspace.dir, 'src/app.txt')).toBe('app\n');
    });

    it('copies untracked files when status.showUntrackedFiles hides them', async () => {
      const source = repository();
      git(source, 'config', 'status.showUntrackedFiles', 'no');
      write(path.join(source, 'local.txt'), 'local fixture\n');

      const workspace = await create(source);
      expect(workspace.strategy).toBe('copy');
      expect(read(workspace.dir, 'local.txt')).toBe('local fixture\n');
    });

    it('clones a clean repository at its commit without writing to the source', async () => {
      const source = repository();
      const head = git(source, 'rev-parse', 'HEAD');
      // A newer mtime makes the index stale, which a plain `git status` would rewrite.
      const later = new Date(Date.now() + 60_000);
      fs.utimesSync(path.join(source, 'README.md'), later, later);
      const indexBefore = fs.readFileSync(path.join(source, '.git', 'index'));
      const refsBefore = git(source, 'for-each-ref');
      globalGitConfig('[clone]\n defaultRemoteName = upstream\n');

      const workspace = await configured(source, true);
      expect((await workspace.metadata()).workspaceDiff).toBe('');
      write(path.join(workspace.dir, 'README.md'), 'changed by the agent\n');
      expect((await workspace.metadata()).workspaceDiff).toContain('+changed by the agent');

      expect(workspace.strategy).toBe('git');
      expect(isAgentWorkspace(workspace.dir)).toBe(true);
      expect(git(workspace.dir, 'rev-parse', 'HEAD')).toBe(head);
      // A push from the workspace has nowhere to go.
      expect(git(workspace.dir, 'remote')).toBe('');
      expect(read(source, 'README.md')).toBe('original\n');
      expect(fs.readFileSync(path.join(source, '.git', 'index'))).toEqual(indexBefore);
      expect(git(source, 'for-each-ref')).toBe(refsBefore);
    });

    it('records committed, uncommitted, new, and deleted files in the diff', async () => {
      const source = repository();
      const workspace = await create(source);

      write(path.join(workspace.dir, 'README.md'), 'original\ncommitted change\n');
      git(workspace.dir, 'commit', '-q', '-am', 'agent commit');
      fs.rmSync(path.join(workspace.dir, 'src', 'app.txt'));
      write(path.join(workspace.dir, 'notes', 'new.txt'), 'new file\n');

      const metadata = await workspace.metadata();

      expect(metadata.workingDir).toBe(workspace.dir);
      expect(metadata.workspaceDiff).toContain('+committed change');
      expect(metadata.workspaceDiff).toContain('diff --git a/src/app.txt b/src/app.txt');
      expect(metadata.workspaceDiff).toContain('deleted file mode');
      expect(metadata.workspaceDiff).toContain('+++ b/notes/new.txt');
    });

    posix('rejects tracked absolute links back into the source in auto mode', async () => {
      const source = repository();
      fs.symlinkSync(path.join(source, 'README.md'), path.join(source, 'linked-readme'));
      commit(source);

      await expect(create(source, 'auto')).rejects.toThrow('links outside working_dir');
      expect(read(source, 'README.md')).toBe('original\n');
    });

    posix(
      'rejects a tracked link through another link to an outside file, readable or missing',
      async () => {
        // Source and clone each have two directory components below root.
        const source = path.join(root, 'repos', 'source');
        makeRepository(source);
        vi.spyOn(os, 'tmpdir').mockReturnValue(root);
        write(path.join(root, 'outside.txt'), 'external data');
        fs.symlinkSync('.', path.join(source, 'alias'));
        fs.symlinkSync('alias/alias/../../outside.txt', path.join(source, 'escape'));
        commit(source);
        expect(read(source, 'escape')).toBe('external data');

        await expect(create(source, 'git')).rejects.toThrow('links outside working_dir');
        fs.rmSync(path.join(root, 'outside.txt'));
        await expect(create(source, 'git')).rejects.toThrow();
      },
    );

    posix('copies symlink placeholders instead of converting them into links', async () => {
      const source = repository();
      const link = path.join(source, 'linked-readme');
      fs.symlinkSync('README.md', link);
      commit(source);
      git(source, 'config', 'core.symlinks', 'false');
      fs.unlinkSync(link);
      git(source, 'checkout-index', '--force', '--index', '--all');
      expect(git(source, 'status', '--porcelain')).toBe('');

      const workspace = await create(source);

      expect(workspace.strategy).toBe('copy');
      expect(fs.lstatSync(path.join(workspace.dir, 'linked-readme')).isFile()).toBe(true);
      expect(read(workspace.dir, 'linked-readme')).toBe('README.md');
      await expect(create(source, 'git')).rejects.toThrow('files all match its current commit');
    });

    posix(
      'preserves source links when global configuration disables symlink checkout',
      async () => {
        const source = repository();
        fs.symlinkSync('README.md', path.join(source, 'linked-readme'));
        commit(source);
        git(source, 'config', 'core.symlinks', 'true');
        globalGitConfig('[core]\n symlinks = false\n');
        const workspace = await create(source);

        expect(workspace.strategy).toBe('git');
        expect(fs.lstatSync(path.join(workspace.dir, 'linked-readme')).isSymbolicLink()).toBe(true);
        expect((await workspace.metadata()).workspaceDiff).toBe('');
        fs.writeFileSync(path.join(workspace.dir, 'linked-readme'), 'changed\n');
        expect((await workspace.metadata()).workspaceDiff).toContain('+changed');
        expect(read(source, 'README.md')).toBe('original\n');
      },
    );

    it('truncates a long diff', async () => {
      const source = repository();
      const workspace = await create(source);
      write(path.join(workspace.dir, 'big.txt'), 'x'.repeat(150_000));

      const { workspaceDiff } = await workspace.metadata();

      const marker = '\n[diff truncated after 100000 characters]';
      expect(workspaceDiff?.slice(100_000)).toBe(marker);
    });

    it.each(['local', 'global'])('isolates the diff from %s Git filters', async (scope) => {
      const source = repository();
      const sourceFiles = listFiles(path.join(source, '.git'));
      const workspace = await create(source);
      const marker = path.join(root, 'filter-ran');
      const script = path.join(root, 'filter.cjs');
      write(
        script,
        `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran');process.stdin.pipe(process.stdout);`,
      );
      globalGitConfig('');
      const attributes = path.join(root, 'attributes');
      write(attributes, '* filter=agent\n');
      git(workspace.dir, 'config', '--' + scope, 'core.attributesFile', attributes);
      git(
        workspace.dir,
        'config',
        '--' + scope,
        'filter.agent.clean',
        `node "${script.split(path.sep).join('/')}"`,
      );
      write(path.join(workspace.dir, '.gitattributes'), '* filter=agent\n');
      write(path.join(workspace.dir, 'README.md'), 'changed\n');
      git(workspace.dir, 'add', 'README.md');
      expect(fs.existsSync(marker)).toBe(true);
      fs.rmSync(marker);

      const { workspaceDiff } = await workspace.metadata();

      expect(workspaceDiff).toContain('+changed');
      expect(fs.existsSync(marker)).toBe(false);
      expect(listFiles(path.join(source, '.git'))).toEqual(sourceFiles);
    });

    posix('ignores links the agent plants next to its workspace', async () => {
      const source = repository();
      const workspace = await create(source);
      const victim = path.join(root, 'victim.txt');
      write(victim, 'keep me\n');
      const victimDir = path.join(root, 'victim-dir');
      fs.mkdirSync(victimDir);
      // An agent that can write to the temp directory knows the workspace's parent.
      const parent = path.dirname(workspace.dir);
      fs.symlinkSync(victim, path.join(parent, 'index'));
      fs.symlinkSync(victimDir, path.join(parent, 'objects'));
      write(path.join(workspace.dir, 'README.md'), 'changed\n');

      const { workspaceDiff } = await workspace.metadata();

      expect(workspaceDiff).toContain('+changed');
      expect(fs.readFileSync(victim, 'utf8')).toBe('keep me\n');
      expect(fs.readdirSync(victimDir)).toEqual([]);
    });

    it('copies filter attributes even when their driver is configured later', async () => {
      const source = repository({ '.gitattributes': '*.txt filter=user\n' });
      const workspace = await create(source);
      const marker = path.join(root, 'filter-ran');
      const filter = path.join(root, 'filter.cjs');
      write(filter, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`);
      const userConfig = path.join(root, 'user.gitconfig');
      write(userConfig, `[filter "user"]\n clean = node "${filter.split(path.sep).join('/')}"\n`);
      write(path.join(workspace.dir, 'src', 'app.txt'), 'changed\n');
      onTestFinished(mockProcessEnv({ GIT_CONFIG_GLOBAL: userConfig }));
      expect(workspace.strategy).toBe('copy');
      expect(await workspace.metadata()).toEqual({ workingDir: workspace.dir });
      expect(fs.existsSync(marker)).toBe(false);
    });

    posix('does not diff a workspace the agent replaced with a link', async () => {
      const source = repository();
      const workspace = await create(source);
      const secrets = path.join(root, 'secrets');
      write(path.join(secrets, 'README.md'), 'secret\n');
      fs.renameSync(workspace.dir, `${workspace.dir}-moved`);
      fs.symlinkSync(secrets, workspace.dir);

      expect(await workspace.metadata()).toEqual({ workingDir: workspace.dir });
    });

    it('clones a linked worktree at its own commit', async () => {
      const main = path.join(root, 'main');
      makeRepository(main);
      const linked = path.join(root, 'linked');
      git(
        main,
        '-c',
        'core.autocrlf=false',
        '-c',
        'core.eol=lf',
        'worktree',
        'add',
        '-q',
        linked,
        '-b',
        'feature',
      );
      write(path.join(linked, 'README.md'), 'feature\n');
      git(linked, 'commit', '-q', '-am', 'feature commit');
      const linkedHead = git(linked, 'rev-parse', 'HEAD');
      const worktreesBefore = git(main, 'worktree', 'list', '--porcelain');

      const workspace = await create(linked);
      write(path.join(workspace.dir, 'README.md'), 'changed by the agent\n');

      expect(workspace.strategy).toBe('git');
      expect(git(workspace.dir, 'rev-parse', 'HEAD')).toBe(linkedHead);
      expect(read(linked, 'README.md')).toBe('feature\n');
      expect(git(linked, 'rev-parse', 'HEAD')).toBe(linkedHead);
      expect(git(main, 'worktree', 'list', '--porcelain')).toBe(worktreesBefore);
    });

    it('copies a repository with uncommitted changes, which git mode rejects', async () => {
      const source = repository();
      const head = git(source, 'rev-parse', 'HEAD');
      write(path.join(source, 'README.md'), 'uncommitted\n');

      const workspace = await create(source);
      git(workspace.dir, 'commit', '-q', '-am', 'agent commit');

      expect(workspace.strategy).toBe('copy');
      expect(read(workspace.dir, 'README.md')).toBe('uncommitted\n');
      expect(await workspace.metadata()).toEqual({ workingDir: workspace.dir });
      expect(git(source, 'rev-parse', 'HEAD')).toBe(head);
      await expect(createAgentWorkspace(source, 'git')).rejects.toThrow(
        'whose files all match its current commit',
      );
    });

    it.each(['--assume-unchanged', '--skip-worktree'])(
      'copies a repository with %s files, which git status does not report',
      async (flag) => {
        const source = repository();
        write(path.join(source, 'README.md'), 'hidden local change\n');
        git(source, 'update-index', flag, 'README.md');

        const workspace = await create(source);

        expect(workspace.strategy).toBe('copy');
        expect(read(workspace.dir, 'README.md')).toBe('hidden local change\n');
        await expect(createAgentWorkspace(source, 'git')).rejects.toThrow(
          'whose files all match its current commit',
        );
      },
    );

    it('copies ignored files unless git mode is requested', async () => {
      const source = repository({ '.gitignore': 'node_modules/\n' });
      git(source, 'config', 'status.showUntrackedFiles', 'no');
      write(path.join(source, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');

      const copied = await configured(source, true);
      globalGitConfig('[clone]\n defaultRemoteName = upstream\n');
      const cloned = await configured(source, 'git');
      expect(git(cloned.dir, 'remote')).toBe('');

      expect(copied.strategy).toBe('copy');
      expect(read(copied.dir, 'node_modules/pkg/index.js')).toBe('module.exports = 1;\n');
      expect(cloned.strategy).toBe('git');
      expect(fs.existsSync(path.join(cloned.dir, 'node_modules'))).toBe(false);
    });

    it('copies a subdirectory of a repository', async () => {
      const source = repository();

      const workspace = await create(path.join(source, 'src'));

      expect(workspace.strategy).toBe('copy');
      expect(fs.readdirSync(workspace.dir)).toEqual(['app.txt']);
    });

    it('rejects repositories with submodules', async () => {
      const source = repository({ '.gitmodules': '[submodule "lib"]\n\tpath = lib\n' });

      await expect(createAgentWorkspace(source)).rejects.toThrow(
        'copy_working_dir does not support git submodules yet',
      );
    });

    it.each([true, false])('rejects populated gitlinks with .gitmodules=%s', async (hasConfig) => {
      const source = repository();
      if (hasConfig) {
        const nestedSource = path.join(root, 'module');
        makeRepository(nestedSource);
        git(
          source,
          '-c',
          'core.autocrlf=false',
          '-c',
          'core.eol=lf',
          '-c',
          'protocol.file.allow=always',
          'submodule',
          'add',
          nestedSource,
          'lib',
        );
      } else {
        makeRepository(path.join(source, 'lib'));
        git(source, 'add', 'lib');
      }
      git(source, 'commit', '-q', '-m', 'populated gitlink');
      expect(git(source, 'status', '--porcelain')).toBe('');
      expect(git(source, 'ls-files', '--stage')).toContain('160000');

      for (const mode of ['auto', 'git'] as const) {
        await expect(create(source, mode)).rejects.toThrow('does not support git submodules');
      }
      expect(read(source, 'lib/README.md')).toBe('original\n');
    });

    it('ignores repository variables inherited from a git hook', async () => {
      const source = repository();
      const head = git(source, 'rev-parse', 'HEAD');
      const other = path.join(root, 'other');
      makeRepository(other, { 'other.txt': 'other\n' });
      const restoreEnv = mockProcessEnv({
        GIT_DIR: path.join(other, '.git'),
        GIT_INDEX_FILE: path.join(other, '.git', 'index'),
        GIT_WORK_TREE: other,
      });
      let workspace: AgentWorkspace;
      try {
        workspace = await create(source);
        write(path.join(workspace.dir, 'README.md'), 'changed\n');
        expect((await workspace.metadata()).workspaceDiff).toContain('+changed');
      } finally {
        restoreEnv();
      }

      expect(workspace.strategy).toBe('git');
      expect(git(workspace.dir, 'rev-parse', 'HEAD')).toBe(head);
      expect(fs.existsSync(path.join(workspace.dir, 'other.txt'))).toBe(false);
    });
  });

  describe('copies', () => {
    it('leaves no workspace when copying either side of a linked worktree', async () => {
      const tempDir = path.join(root, 'tmp');
      fs.mkdirSync(tempDir);
      vi.spyOn(os, 'tmpdir').mockReturnValue(tempDir);
      await expect(create(path.join(root, 'missing'))).rejects.toThrow(
        'copy_working_dir: working_dir does not exist',
      );
      const source = repository();
      const linked = path.join(root, 'linked');
      git(source, 'worktree', 'add', '-q', '--detach', linked);
      const linkedGitFile = read(linked, '.git');
      write(path.join(source, 'README.md'), 'uncommitted\n');

      write(path.join(linked, 'README.md'), 'linked changes\n');
      await expect(create(source)).rejects.toThrow('linked worktree metadata');
      await expect(create(linked)).rejects.toThrow('it belongs to a git worktree or submodule');
      expect(fs.readdirSync(tempDir)).toEqual([]);
      expect(read(linked, '.git')).toBe(linkedGitFile);
      expect(fs.realpathSync.native(git(linked, 'rev-parse', '--show-toplevel'))).toBe(
        fs.realpathSync.native(linked),
      );
    });

    posix(
      'rejects symbolic git metadata that redirects the working tree to the source',
      async () => {
        const source = repository();
        git(source, 'config', 'core.worktree', source);
        fs.renameSync(path.join(source, '.git'), path.join(source, 'metadata'));
        fs.symlinkSync('metadata', path.join(source, '.git'));
        write(path.join(source, 'README.md'), 'uncommitted\n');

        await expect(create(source, 'copy')).rejects.toThrow('symbolic .git metadata');
        expect(read(source, 'README.md')).toBe('uncommitted\n');
      },
    );

    posix('preserves relative links that stay inside working_dir', async () => {
      const source = path.join(root, 'fixture');
      write(path.join(source, 'data.txt'), 'data\n');
      fs.symlinkSync('../data.txt', path.join(root, 'fixture', 'link-parent'), 'file');
      fs.mkdirSync(path.join(source, 'bin'));
      fs.symlinkSync('../data.txt', path.join(source, 'bin', 'data'));

      await expect(createAgentWorkspace(source)).rejects.toThrow('links outside working_dir');
      fs.rmSync(path.join(source, 'link-parent'));
      const workspace = await create(source);

      expect(fs.readlinkSync(path.join(workspace.dir, 'bin', 'data'))).toBe('../data.txt');
      expect(read(workspace.dir, 'bin/data')).toBe('data\n');
    });

    posix(
      'rejects relative links that point back to the source after copy relocation',
      async () => {
        const source = path.join(root, 'fixture');
        const original = path.join(source, 'file.txt');
        write(original, 'original\n');
        const filesystemRoot = path.parse(source).root;
        const target = path.join(
          path.relative(source, filesystemRoot),
          path.relative(filesystemRoot, original),
        );
        fs.symlinkSync(target, path.join(source, 'link'));
        expect(fs.realpathSync(path.join(source, 'link'))).toBe(original);

        await expect(create(source, 'copy')).rejects.toThrow('links outside working_dir');

        expect(fs.readFileSync(original, 'utf8')).toBe('original\n');
        expect(fs.readlinkSync(path.join(source, 'link'))).toBe(target);
      },
    );

    posix('rejects absolute links', async () => {
      const source = path.join(root, 'fixture');
      write(path.join(root, 'outside.txt'), 'outside\n');
      fs.mkdirSync(source);
      fs.symlinkSync(path.join(root, 'outside.txt'), path.join(source, 'outside'));

      await expect(createAgentWorkspace(source)).rejects.toThrow(
        `copy_working_dir cannot copy ${path.join(source, 'outside')}: it links outside working_dir`,
      );
    });

    posix('rejects relative links that escape through another link', async () => {
      const source = path.join(root, 'fixture');
      write(path.join(root, 'outside.txt'), 'outside\n');
      fs.mkdirSync(source);
      fs.symlinkSync('.', path.join(source, 'alias'));
      // Lexically inside fixture, but alias resolves before .. is traversed.
      fs.symlinkSync('alias/../outside.txt', path.join(source, 'escape'));

      await expect(create(source, 'copy')).rejects.toThrow('links outside working_dir');
    });

    it('rejects copied git metadata that redirects its working tree to the source', async () => {
      const source = repository();
      git(source, 'config', 'core.worktree', source);
      write(path.join(source, 'README.md'), 'uncommitted\n');

      await expect(create(source)).rejects.toThrow('core.worktree');
      expect(read(source, 'README.md')).toBe('uncommitted\n');
    });

    it('rejects tilde-expanded core.worktree in copy mode', async () => {
      const source = repository();
      const relativeToHome = path.relative(os.homedir(), source).split(path.sep).join('/');
      git(source, 'config', 'core.worktree', `~/${relativeToHome}`);
      write(path.join(source, 'README.md'), 'uncommitted\n');

      await expect(create(source, 'copy')).rejects.toThrow('core.worktree');
      expect(read(source, 'README.md')).toBe('uncommitted\n');
    });

    it('keeps a relative git working tree inside the copy', async () => {
      const source = repository();
      git(source, 'config', 'core.worktree', '..');
      write(path.join(source, 'README.md'), 'uncommitted\n');

      const workspace = await create(source);
      git(
        workspace.dir,
        '-c',
        'core.autocrlf=false',
        '-c',
        'core.eol=lf',
        'checkout',
        '--',
        'README.md',
      );

      expect(read(workspace.dir, 'README.md')).toBe('original\n');
      expect(read(source, 'README.md')).toBe('uncommitted\n');
    });

    it('rejects core.worktree that points back to the source after auto relocation', async () => {
      const source = repository();
      const filesystemRoot = path.parse(source).root;
      const target = path.join(
        path.relative(path.join(source, '.git'), filesystemRoot),
        path.relative(filesystemRoot, source),
      );
      git(source, 'config', 'core.worktree', target);
      write(path.join(source, 'README.md'), 'uncommitted\n');
      expect(fs.realpathSync.native(git(source, 'rev-parse', '--show-toplevel'))).toBe(
        fs.realpathSync.native(source),
      );

      await expect(create(source, 'auto')).rejects.toThrow('core.worktree');

      expect(read(source, 'README.md')).toBe('uncommitted\n');
    });

    it('rejects copied git metadata with a shared common directory', async () => {
      const source = repository();
      const linked = path.join(root, 'linked');
      git(source, 'worktree', 'add', '-q', linked, '-b', 'feature');
      const gitDir = git(linked, 'rev-parse', '--absolute-git-dir');
      fs.unlinkSync(path.join(linked, '.git'));
      fs.cpSync(gitDir, path.join(linked, '.git'), { recursive: true });
      // A directory-shaped gitdir can still share HEAD, refs, and objects elsewhere.
      fs.writeFileSync(path.join(linked, '.git', 'commondir'), path.join(source, '.git'));

      await expect(create(linked, 'copy')).rejects.toThrow('shares a git common directory');
    });

    posix('rejects special files', async () => {
      const source = path.join(root, 'fixture');
      fs.mkdirSync(source);
      execFileSync('mkfifo', [path.join(source, 'pipe')]);
      await expect(create(source)).rejects.toThrow('it is not a regular file or directory');
    });

    it.each([
      ['copy', 'source'],
      ['auto', 'nested'],
      ['copy', 'symlink'],
    ] as const)('copies with %s mode when the temp directory is %s', async (mode, location) => {
      if (location === 'symlink' && process.platform === 'win32') {
        return;
      }
      const source = path.join(root, 'fixture');
      write(path.join(source, 'file.txt'), 'original\n');
      let tempDir = source;
      if (location !== 'source') {
        tempDir = path.join(source, '.tmp');
        fs.mkdirSync(tempDir);
      }
      if (location === 'symlink') {
        const link = path.join(root, 'temp-link');
        fs.symlinkSync(tempDir, link);
        tempDir = link;
      }
      const sourceFiles = listFiles(source);
      vi.spyOn(os, 'tmpdir').mockReturnValue(tempDir);
      const workspace = await create(source, mode);

      expect(workspace.strategy).toBe('copy');
      expect(read(workspace.dir, 'file.txt')).toBe('original\n');
      write(path.join(workspace.dir, 'file.txt'), 'changed\n');
      expect(listFiles(source)).toEqual(sourceFiles);
      expect(read(source, 'file.txt')).toBe('original\n');
      await workspace.remove();
      expect(fs.existsSync(path.dirname(workspace.dir))).toBe(false);
    });
  });

  describe('workspace ownership', () => {
    it('rejects released workspaces even if removal is repeated', async () => {
      const workspace = await create(root, 'copy');
      await workspace.remove();
      await workspace.remove();
      expect(fs.existsSync(path.dirname(workspace.dir))).toBe(false);
      expect(isAgentWorkspace(workspace.dir)).toBe(false);
      expect(() =>
        assertIsolatedWorkingDir({ working_dir: workspace.dir, copy_working_dir: true }),
      ).toThrow('This call was not made by an eval step');
    });

    posix.each(['workspace', 'parent'])(
      'rejects a live workspace whose %s was replaced with a link',
      async (part) => {
        const source = path.join(root, 'fixture');
        write(path.join(source, 'file.txt'), 'content\n');
        const workspace = await create(source, 'copy');
        const replaced = part === 'workspace' ? workspace.dir : path.dirname(workspace.dir);
        const moved = `${replaced}-moved`;
        fs.renameSync(replaced, moved);
        fs.symlinkSync(moved, replaced);
        try {
          expect(() => isAgentWorkspace(workspace.dir)).toThrow('workspace is no longer available');
          expect(() =>
            assertIsolatedWorkingDir({ working_dir: workspace.dir, copy_working_dir: true }),
          ).toThrow('workspace is no longer available');
        } finally {
          fs.unlinkSync(replaced);
          fs.renameSync(moved, replaced);
        }
      },
    );
  });

  describe('createAgentWorkspaceForConfig', () => {
    it.each(['yes', 1, null])('rejects invalid copy_working_dir %s', async (copy_working_dir) => {
      await expect(createAgentWorkspaceForConfig({ copy_working_dir })).rejects.toThrow(
        "copy_working_dir must be true, false, 'git', or 'copy'",
      );
    });

    it('does nothing without copy_working_dir', async () => {
      await expect(createAgentWorkspaceForConfig({ working_dir: root })).resolves.toBeUndefined();
      await expect(createAgentWorkspaceForConfig(undefined)).resolves.toBeUndefined();
      await expect(
        createAgentWorkspaceForConfig({ copy_working_dir: false }),
      ).resolves.toBeUndefined();
    });

    it('renders working_dir and resolves it against the config directory', async () => {
      makeRepository(path.join(root, 'fixtures', 'app'), { 'file.txt': 'content\n' });
      cliState.basePath = root;

      const workspace = await configured('fixtures/{{ fixture }}', 'copy', { fixture: 'app' });
      expect(workspace.strategy).toBe('copy');
      expect(read(workspace.dir, 'file.txt')).toBe('content\n');
    });

    it('requires working_dir', async () => {
      await expect(createAgentWorkspaceForConfig({ copy_working_dir: true })).rejects.toThrow(
        'copy_working_dir requires working_dir',
      );
    });
  });
});
