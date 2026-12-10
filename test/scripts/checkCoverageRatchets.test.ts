import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COVERAGE_RATCHET_REPORTS,
  DEFAULT_COVERAGE_THRESHOLDS,
  evaluateCoverageRatchets,
  getChangedFiles,
  parseChangedFileList,
  readGithubPullRequestBaseSha,
  runCoverageRatchetCli,
  summarizeFileCoverage,
} from '../../scripts/checkCoverageRatchets';
import { mockProcessEnv } from '../util/utils';

const incomplete = {
  statementMap: {
    0: { start: { line: 4 } },
    1: { start: { line: 4 } },
    2: { start: { line: 9 } },
    3: { start: { line: 11 } },
  },
  s: { 0: 1, 1: 0, 2: 0, 3: 0 },
  fnMap: { 0: {}, 1: {} },
  f: { 0: 0, 1: 1 },
  branchMap: { 0: {} },
  b: { 0: [1, 0, 1] },
};

describe('coverage ratchets', () => {
  const repoRoot = path.resolve('/repo');
  const backendReport = COVERAGE_RATCHET_REPORTS.find((report) => report.name === 'backend');
  const frontendReport = COVERAGE_RATCHET_REPORTS.find((report) => report.name === 'frontend');

  if (!backendReport || !frontendReport) {
    throw new Error('Expected backend and frontend coverage ratchet reports');
  }

  it.each(['src/newFeature.ts', 'packages/contracts/src/newFeature.ts'])(
    'reports independent floors for %s and critical files, skipping ordinary edits',
    (added) => {
      const legacy = 'src/legacy.ts';
      const critical = [
        'src/assertions/contains.ts',
        'src/evaluator/engine.ts',
        'src/evaluator/runEval.ts',
        'src/progress/evaluationProgress.ts',
      ];
      const result = evaluateCoverageRatchets({
        changedFiles: [
          { path: added, status: 'A' },
          { path: legacy, status: 'M' },
          ...critical.map((path) => ({ path, status: 'M' as const })),
        ],
        coverageMap: Object.fromEntries(
          [added, legacy, ...critical].map((file) => [file, incomplete]),
        ),
        repoRoot,
        report: backendReport,
      });
      expect(result.skippedFiles).toEqual([legacy]);
      expect(result.checkedFiles.map((x) => x.file)).toEqual([added, ...critical]);
      expect(result.failures).toMatchObject([
        { file: added, reason: 'new source file' },
        ...critical.map((file) => ({ file, reason: 'critical path' })),
      ]);
      for (const { message } of result.failures) {
        expect(message).toContain('lines 33.33% < 80%');
        expect(message).toContain('statements 25.00% < 80%');
        expect(message).toContain('functions 50.00% < 80%');
        expect(message).toContain('branches 66.67% < 70%');
      }
    },
  );

  it('fails added contracts source files missing from backend coverage', () => {
    const file = 'packages/contracts/src/newFeature.ts';
    const result = evaluateCoverageRatchets({
      changedFiles: [{ path: file, status: 'A' }],
      coverageMap: {},
      repoRoot,
      report: backendReport,
    });

    expect(result.failures).toEqual([
      {
        file,
        reason: 'new source file',
        message: `No coverage entry found for ${file}`,
      },
    ]);
  });

  it('accepts fully covered contracts source files in backend coverage', () => {
    const file = 'packages/contracts/src/newFeature.ts';
    const result = evaluateCoverageRatchets({
      changedFiles: [{ path: file, status: 'A' }],
      coverageMap: {
        [path.join(repoRoot, file)]: {
          statementMap: { 0: { start: { line: 1 } } },
          s: { 0: 1 },
          fnMap: {},
          f: {},
          branchMap: {},
          b: {},
        },
      },
      repoRoot,
      report: backendReport,
    });

    expect(result.failures).toEqual([]);
    expect(result.checkedFiles).toHaveLength(1);
    expect(result.checkedFiles[0].file).toBe(file);
  });

  it('keeps contracts source files outside the frontend report', () => {
    const result = evaluateCoverageRatchets({
      changedFiles: [{ path: 'packages/contracts/src/newFeature.ts', status: 'A' }],
      coverageMap: {},
      repoRoot,
      report: frontendReport,
    });

    expect(result).toEqual({ checkedFiles: [], failures: [], skippedFiles: [] });
  });

  it('accepts an absolute frontend entry exactly at the coverage floors', () => {
    const file = 'src/app/src/components/NewThing.tsx';
    const hits = { 0: 1, 1: 1, 2: 1, 3: 1, 4: 0 };
    const locations = {
      0: { start: { line: 1 } },
      1: { start: { line: 2 } },
      2: { start: { line: 3 } },
      3: { start: { line: 4 } },
      4: { start: { line: 5 } },
    };
    const result = evaluateCoverageRatchets({
      changedFiles: [{ path: file, status: 'A' }],
      coverageMap: {
        [path.join(repoRoot, file)]: {
          statementMap: locations,
          s: hits,
          fnMap: locations,
          f: hits,
          branchMap: { 0: {}, 1: {} },
          b: { 0: [1, 0, 1, 1], 1: [1, 0, 1, 0, 1, 1] },
        },
      },
      repoRoot,
      report: frontendReport,
      thresholds: DEFAULT_COVERAGE_THRESHOLDS,
    });
    expect(result.failures).toEqual([]);
    expect(result.checkedFiles).toMatchObject([{ file }]);
  });

  it('excludes browser tests without excluding production browser helpers', () => {
    const helper = 'src/app/src/components/model.browserHelpers.tsx';
    const result = evaluateCoverageRatchets({
      changedFiles: [
        { path: 'src/app/src/components/model.browser.ts', status: 'A' },
        { path: 'src/app/src/components/model.browser.tsx', status: 'A' },
        { path: helper, status: 'A' },
      ],
      coverageMap: {},
      repoRoot,
      report: frontendReport,
    });

    expect(result.failures).toEqual([
      {
        file: helper,
        reason: 'new source file',
        message: `No coverage entry found for ${helper}`,
      },
    ]);
    expect(result.checkedFiles).toEqual([]);
  });

  it('parses added, modified, and renamed files from git name-status output', () => {
    expect(
      parseChangedFileList(
        'A\tsrc/new.ts\nM\tsrc/existing.ts\nR100\tsrc/old.ts\tsrc/new-name.ts\n',
      ),
    ).toEqual([
      { path: 'src/new.ts', status: 'A' },
      { path: 'src/existing.ts', status: 'M' },
      { path: 'src/new-name.ts', status: 'R' },
    ]);
  });

  it('counts a line once when its first statement misses and a later statement executes', () => {
    const summary = summarizeFileCoverage({ ...incomplete, s: { 0: 0, 1: 1, 2: 1, 3: 1 } });
    expect(summary.lines).toEqual({ covered: 3, total: 3, pct: 100 });
    expect(summary.statements).toEqual({ covered: 3, total: 4, pct: 75 });
  });

  it('reports missing CLI flag values before reading git state', () => {
    expect(() => runCoverageRatchetCli(['--report'])).toThrow('Missing value for --report');
    expect(() => runCoverageRatchetCli(['--base', '--report', 'backend'])).toThrow(
      'Missing value for --base',
    );
  });

  it('fails explicit report runs when the coverage artifact is missing', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-ratchet-'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      expect(runCoverageRatchetCli(['--report', 'backend'], tempDir)).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith(
        '[coverage-ratchet] backend: missing coverage/coverage-final.json',
      );
    } finally {
      errorSpy.mockRestore();
      fs.rmSync(tempDir, { force: true, recursive: true });
    }
  });
});

describe('explicit coverage bases', () => {
  let repo: string;
  let baseSha: string;
  const featureDiff = [{ path: 'src/feature.ts', status: 'A' }];

  function git(...args: string[]): string {
    return execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'user.name=Coverage test',
        '-c',
        'user.email=coverage@example.invalid',
        ...args,
      ],
      { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
  }

  beforeAll(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-ratchet-git-'));
    git('init', '--initial-branch=main');
    fs.mkdirSync(path.join(repo, 'src/assertions'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/assertions/legacy.ts'), 'export const value = 1;\n');
    git('add', 'src');
    git('commit', '-m', 'initial');

    git('checkout', '-b', 'feature');
    fs.writeFileSync(path.join(repo, 'src/assertions/legacy.ts'), 'export const value = 2;\n');
    fs.writeFileSync(path.join(repo, 'src/feature.ts'), 'export const feature = true;\n');
    git('add', 'src');
    git('commit', '-m', 'original broad feature');

    git('checkout', '-b', 'foundation', 'main');
    fs.writeFileSync(path.join(repo, 'foundation.txt'), 'shared fixtures\n');
    git('add', 'foundation.txt');
    git('commit', '-m', 'foundation');
    baseSha = git('rev-parse', 'HEAD');

    git('checkout', 'feature');
    git('merge', '--no-commit', '--no-ff', 'foundation');
    git('restore', '--source=foundation', '--staged', '--worktree', 'src/assertions/legacy.ts');
    git('commit', '-m', 'restack and keep only the owned feature');
    const remote = path.join(repo, 'remote.git');
    git('clone', '--bare', repo, remote);
    git('--git-dir', remote, 'update-ref', 'refs/heads/remote-foundation', baseSha);
    git('--git-dir', remote, 'update-ref', 'refs/heads/fetch-only-foundation', baseSha);
    git('remote', 'add', 'origin', remote);
    git('update-ref', 'refs/remotes/origin/remote-foundation', baseSha);
  });

  beforeEach(() =>
    mockProcessEnv({
      GITHUB_ACTIONS: 'true',
      GITHUB_EVENT_PATH: undefined,
      GITHUB_BASE_REF: undefined,
    }),
  );

  afterAll(() => fs.rmSync(repo, { recursive: true, force: true }));

  it('checks the stacked PR diff instead of changes from the merge first parent', () => {
    expect(getChangedFiles(repo).map((file) => file.path)).toContain('src/assertions/legacy.ts');
    expect(getChangedFiles(repo, baseSha)).toEqual(featureDiff);
    expect(getChangedFiles(repo, 'foundation')).toEqual(featureDiff);
  });

  it('uses the PR event base ahead of the first parent', () => {
    const event = path.join(repo, 'event.json');
    fs.writeFileSync(event, JSON.stringify({ pull_request: { base: { sha: baseSha } } }));
    mockProcessEnv({ GITHUB_EVENT_PATH: event });
    expect(readGithubPullRequestBaseSha(event)).toBe(baseSha);
    expect(getChangedFiles(repo)).toEqual(featureDiff);
  });

  it('resolves a base branch that exists only as a remote-tracking ref', () => {
    expect(getChangedFiles(repo, 'remote-foundation')).toEqual(featureDiff);
  });

  it('uses a fetched base without reusing FETCH_HEAD after a later failed fetch', () => {
    expect(getChangedFiles(repo, 'fetch-only-foundation')).toEqual(featureDiff);
    expect(() => getChangedFiles(repo, 'missing-after-successful-fetch')).toThrow(
      'Unable to determine changed files from explicit coverage base missing-after-successful-fetch',
    );
  });

  it('rejects fetch refspecs without rewriting the checked out branch', () => {
    const head = git('rev-parse', 'HEAD');
    expect(() => getChangedFiles(repo, 'foundation:refs/heads/feature')).toThrow(
      'Unable to determine changed files from explicit coverage base',
    );
    expect(git('rev-parse', 'HEAD')).toBe(head);
  });

  it('fails instead of falling back when the explicit base has unrelated history', () => {
    const unrelated = git('commit-tree', 'HEAD^{tree}', '-m', 'unrelated history');
    expect(() => getChangedFiles(repo, unrelated)).toThrow(
      'Unable to determine changed files from explicit coverage base',
    );
  });

  it.each(['--output=coverage.txt', '-h'])('rejects git options as explicit bases: %s', (base) => {
    expect(() => getChangedFiles(repo, base)).toThrow(
      'Coverage base must be a commit or ref, not a git option',
    );
  });
});
