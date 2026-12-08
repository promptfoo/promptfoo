import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { validateOnBranch } from '../../../src/codeScan/git/diff';
import { extractMetadata } from '../../../src/codeScan/git/metadata';
import { GitError, GitMetadataError } from '../../../src/types/codeScan';

describe('code scan metadata with real git', () => {
  let repoPath: string;
  let baseSha: string;
  let priorSha: string;
  let compareSha: string;

  async function git(
    args: string[],
    input?: string,
    author = 'First author',
    date = '2025-01-14T10:00:00Z',
  ): Promise<string> {
    const command = promisify(execFile)('git', ['-c', 'commit.gpgSign=false', ...args], {
      cwd: repoPath,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: author,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
        GIT_AUTHOR_EMAIL: 'metadata-test@example.com',
        GIT_COMMITTER_NAME: 'Metadata test',
        GIT_COMMITTER_EMAIL: 'metadata-test@example.com',
      },
    });
    command.child.stdin?.end(input);
    return (await command).stdout.trim();
  }

  beforeAll(async () => {
    repoPath = await mkdtemp(path.join(tmpdir(), 'promptfoo-git-metadata-'));
    await git(['init', '--template=', '--initial-branch=main']);
    const tree = await git(['mktree'], '');
    baseSha = await git(['commit-tree', tree, '-m', 'base']);
    priorSha = await git(['commit-tree', tree, '-p', baseSha, '-m', 'first']);
    compareSha = await git(
      ['commit-tree', tree, '-p', priorSha, '-m', 'feature; literal text', '-m', 'Commit body'],
      undefined,
      'Latest author',
      '2025-01-15T10:30:00Z',
    );
    await git(['update-ref', 'refs/heads/main', baseSha]);
    await git(['update-ref', 'refs/heads/feature/topic', compareSha]);
  });

  beforeEach(async () => {
    await git(['symbolic-ref', 'HEAD', 'refs/heads/feature/topic']);
  });

  afterAll(async () => {
    if (repoPath) {
      await rm(repoPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  it('extracts the comparison refs, commits, and author through the installed Git client', async () => {
    const metadata = await extractMetadata(repoPath, 'main', 'feature/topic');

    expect(metadata).toMatchObject({
      baseBranch: 'main',
      baseRef: 'main',
      baseSha,
      branch: 'feature/topic',
      compareRef: 'feature/topic',
      compareSha,
      commitMessages: [
        `${compareSha.slice(0, 7)}: feature; literal text`,
        `${priorSha.slice(0, 7)}: first`,
      ],
      author: 'Latest author',
    });
    expect(new Date(metadata.timestamp).toISOString()).toBe('2025-01-15T10:30:00.000Z');
    await expect(validateOnBranch(repoPath)).resolves.toBe('feature/topic');
    const single = await extractMetadata(repoPath, priorSha, compareSha);
    expect(single.commitMessages).toEqual([compareSha.slice(0, 7) + ': feature; literal text']);
  });

  it('reports invalid comparison refs as metadata errors', async () => {
    await expect(extractMetadata(repoPath, 'missing-base', 'feature/topic')).rejects.toThrow(
      GitMetadataError,
    );
  });

  it('rejects a detached checkout', async () => {
    await git(['update-ref', '--no-deref', 'HEAD', compareSha]);

    await expect(validateOnBranch(repoPath)).rejects.toThrow(GitError);
    await expect(validateOnBranch(repoPath)).rejects.toThrow('Not on a branch');
  });

  it('handles comparisons with no commits', async () => {
    const metadata = await extractMetadata(repoPath, 'main', 'main');
    expect(metadata).toMatchObject({ author: 'Unknown', commitMessages: [] });
    expect(Number.isNaN(Date.parse(metadata.timestamp))).toBe(false);
  });

  it('identifies an unborn branch before its first commit', async () => {
    await git(['symbolic-ref', 'HEAD', 'refs/heads/new/topic']);
    await expect(validateOnBranch(repoPath)).resolves.toBe('new/topic');
  });

  it('uses only the resolved commits for full-scan metadata', async () => {
    const metadata = await extractMetadata(repoPath, 'main', 'feature/topic', true);

    expect(metadata).toEqual({
      baseBranch: baseSha,
      baseRef: baseSha,
      baseSha,
      branch: compareSha,
      compareRef: compareSha,
      compareSha,
      commitMessages: [],
      author: 'Unknown',
      timestamp: expect.any(String),
    });
    expect(Number.isNaN(Date.parse(metadata.timestamp))).toBe(false);
    await expect(extractMetadata(repoPath, 'private-missing-ref', 'HEAD', true)).rejects.toThrow(
      /^Failed to resolve full-scan revisions$/,
    );
  });

  it('preserves the branch name when a tag has the same name', async () => {
    await git(['update-ref', 'refs/heads/review/collision', compareSha]);
    await git(['update-ref', 'refs/tags/review/collision', compareSha]);
    await git(['symbolic-ref', 'HEAD', 'refs/heads/review/collision']);
    await expect(validateOnBranch(repoPath)).resolves.toBe('review/collision');
  });

  it('rejects a symbolic HEAD that points to a tag', async () => {
    await git(['update-ref', 'refs/tags/nonbranch', compareSha]);
    await git(['symbolic-ref', 'HEAD', 'refs/tags/nonbranch']);
    await expect(validateOnBranch(repoPath)).rejects.toThrow('Failed to validate branch');
  });

  it.each(['--help', '--output=ignored'])(
    'rejects option-like refs as metadata errors',
    async (ref) => {
      await expect(extractMetadata(repoPath, ref, 'feature/topic')).rejects.toThrow(
        GitMetadataError,
      );
    },
  );

  it('includes commits on both sides of a diverged branch', async () => {
    const tree = await git(['rev-parse', 'main^{tree}']);
    const other = await git(['commit-tree', tree, '-p', baseSha, '-m', 'other side']);
    const metadata = await extractMetadata(repoPath, other, compareSha);
    expect(metadata.commitMessages.sort()).toEqual(
      [
        `${compareSha.slice(0, 7)}: feature; literal text`,
        `${priorSha.slice(0, 7)}: first`,
        `${other.slice(0, 7)}: other side`,
      ].sort(),
    );
  });

  it('reports a log failure after both revisions resolve', async () => {
    const tree = await git(['rev-parse', 'main^{tree}']);
    const actor = 'Author <test@example.com> 1700000000 +0000';
    const broken = await git(
      ['hash-object', '-t', 'commit', '-w', '--stdin'],
      [
        'tree ' + tree,
        'parent ' + 'f'.repeat(baseSha.length),
        'author ' + actor,
        'committer ' + actor,
        '',
        'orphaned',
        '',
      ].join('\n'),
    );
    const error = await extractMetadata(repoPath, 'main', broken).catch((e) => e);
    expect(error).toBeInstanceOf(GitMetadataError);
    expect(error.message).toMatch(/^Failed to extract git metadata/);
  });
});
