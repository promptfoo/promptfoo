/**
 * GitHub API Client Tests
 */

import * as github from '@actions/github';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getGitHubContext,
  getPRFiles,
  partitionReviewCommentsByDiff,
} from '../../code-scan-action/src/github';

import type { Comment } from '../../src/types/codeScan';

const mocks = vi.hoisted(() => {
  // Mock diff that includes src/auth.ts with lines 40-100 in scope
  const mockDiff = `diff --git a/src/auth.ts b/src/auth.ts
index abc123..def456 100644
--- a/src/auth.ts
+++ b/src/auth.ts
@@ -40,60 +40,60 @@
 context line 40
 context line 41
 context line 42
+added line 43
 context line 44
 context line 45
 context line 46
 context line 47
 context line 48
 context line 49
 context line 50
 context line 51
 context line 52
 context line 53
 context line 54
 context line 55
 context line 56
 context line 57
 context line 58
 context line 59
 context line 60
`;

  return {
    core: {
      info: vi.fn(),
      warning: vi.fn(),
      error: vi.fn(),
    },
    github: {
      getOctokit: vi.fn(),
      context: {
        eventName: 'pull_request',
        repo: {
          owner: 'test-owner',
          repo: 'test-repo',
        },
        payload: {
          pull_request: {
            number: 123,
            head: {
              sha: 'abc123',
            },
          },
        },
      },
    },
    mockDiff,
    pulls: {
      get: vi.fn(),
      listFiles: vi.fn(),
    },
  };
});

// Mock @actions/core
vi.mock('@actions/core', () => mocks.core);
vi.mock('../../code-scan-action/node_modules/@actions/core/lib/core.js', () => mocks.core);

// Mock both the root specifiers and the nested package entries resolved from code-scan-action.
vi.mock('@actions/github', () => mocks.github);
vi.mock('../../code-scan-action/node_modules/@actions/github/lib/github.js', () => mocks.github);

const mockDiff = mocks.mockDiff;

describe('GitHub API Client', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.github.context.eventName = 'pull_request';
    mocks.github.context.repo = {
      owner: 'test-owner',
      repo: 'test-repo',
    };
    mocks.github.context.payload = {
      pull_request: {
        number: 123,
        head: {
          sha: 'abc123',
        },
      },
    };
    mocks.pulls.get.mockImplementation(async (options) => ({
      data: options?.mediaType
        ? mockDiff
        : { head: { sha: 'abc123' }, base: { sha: 'b'.repeat(40) } },
    }));
    mocks.github.getOctokit.mockReturnValue({
      rest: { pulls: mocks.pulls },
    });
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('getGitHubContext', () => {
    it('should extract context from github.context', async () => {
      const context = await getGitHubContext('test-token');

      expect(context).toEqual({
        owner: 'test-owner',
        repo: 'test-repo',
        number: 123,
        sha: 'abc123',
      });
      expect(mocks.github.getOctokit).not.toHaveBeenCalled();
    });

    it('uses the authenticated Actions client for workflow dispatch', async () => {
      github.context.eventName = 'workflow_dispatch';
      github.context.payload = { inputs: { pr_number: '456' } };
      mocks.pulls.get.mockResolvedValue({ data: { number: 456, head: { sha: 'head-sha' } } });

      await expect(getGitHubContext('dispatch-token')).resolves.toEqual({
        owner: 'test-owner',
        repo: 'test-repo',
        number: 456,
        sha: 'head-sha',
      });
      expect(mocks.github.getOctokit).toHaveBeenCalledWith('dispatch-token');
      expect(mocks.pulls.get).toHaveBeenCalledWith({
        owner: 'test-owner',
        repo: 'test-repo',
        pull_number: 456,
      });
    });

    it('preserves workflow dispatch API failures', async () => {
      github.context.eventName = 'workflow_dispatch';
      github.context.payload = { inputs: { pr_number: '456' } };
      mocks.pulls.get.mockRejectedValue(new Error('Not Found'));

      await expect(getGitHubContext('dispatch-token')).rejects.toThrow('Not Found');
    });

    it('should throw error when not in PR context', async () => {
      const originalPayload = github.context.payload;
      github.context.payload = {};

      await expect(getGitHubContext('test-token')).rejects.toThrow(
        'This action requires a pull_request event or workflow_dispatch with pr_number input',
      );

      github.context.payload = originalPayload;
    });
  });

  describe('getPRFiles', () => {
    const context = { owner: 'owner', repo: 'repo', number: 12, sha: 'head-sha' };

    it('maps filenames and statuses from the Actions REST client', async () => {
      mocks.pulls.listFiles.mockResolvedValue({
        data: [{ filename: 'src/file with spaces.ts', status: 'modified' }],
      });

      await expect(getPRFiles('files-token', context)).resolves.toEqual([
        { path: 'src/file with spaces.ts', status: 'modified' },
      ]);
      expect(mocks.github.getOctokit).toHaveBeenCalledWith('files-token');
      expect(mocks.pulls.listFiles).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'repo',
        pull_number: 12,
      });
    });

    it('preserves list-files API failures', async () => {
      mocks.pulls.listFiles.mockRejectedValue(new Error('Forbidden'));
      await expect(getPRFiles('files-token', context)).rejects.toThrow('Forbidden');
    });
  });

  describe('partitionReviewCommentsByDiff', () => {
    const baseSha = 'b'.repeat(40);
    const mockContext = {
      owner: 'test-owner',
      repo: 'test-repo',
      number: 123,
      sha: 'abc123',
    };

    const partition = (comments: Comment[]) =>
      partitionReviewCommentsByDiff('fake-token', mockContext, comments, baseSha);

    it('keeps a comment inline only when its exact line is in the diff', async () => {
      // The mock diff covers src/auth.ts lines 40-60. Line 50 is inside that range.
      const result = await partition([
        {
          file: 'src/auth.ts',
          line: 50,
          finding: 'Finding on a changed line',
        },
      ]);

      // Location is preserved exactly - never clamped/moved to a different line.
      expect(result.lineComments).toEqual([
        expect.objectContaining({
          file: 'src/auth.ts',
          line: 50,
        }),
      ]);
      expect(result.generalComments).toEqual([]);
      expect(result.invalidLineComments).toEqual([]);
    });

    it('routes an out-of-diff line to a general comment preserving its original location (no clamping)', async () => {
      // src/auth.ts is in the diff but line 500 is far outside the 40-60 hunk. The previous
      // behavior clamped this to line 61 (nearest visible line), silently re-pointing the
      // finding at unrelated code. It must now be preserved at line 500 as a general comment.
      const result = await partition([
        {
          file: 'src/auth.ts',
          line: 500,
          finding: 'Finding on an unchanged line reported by full-repo tracing',
        },
      ]);

      expect(result.lineComments).toEqual([]);
      expect(result.generalComments).toEqual([]);
      expect(result.invalidLineComments).toEqual([
        expect.objectContaining({
          file: 'src/auth.ts',
          line: 500,
        }),
      ]);
    });

    it('routes a comment on a file absent from the diff to a general comment', async () => {
      const result = await partition([
        {
          file: 'src/outside-diff.ts',
          line: 12,
          finding: 'Finding outside the diff',
        },
      ]);

      expect(result.lineComments).toEqual([]);
      expect(result.invalidLineComments).toEqual([
        expect.objectContaining({
          file: 'src/outside-diff.ts',
          line: 12,
        }),
      ]);
    });

    it('keeps a multi-line comment inline only when both endpoints are in the diff', async () => {
      const result = await partition([
        {
          file: 'src/auth.ts',
          startLine: 45,
          line: 50,
          finding: 'Multi-line finding fully inside the hunk',
        },
        {
          file: 'src/auth.ts',
          startLine: 30,
          line: 50,
          finding: 'Multi-line finding whose start is outside the hunk',
        },
        {
          file: 'src/auth.ts',
          startLine: 45,
          line: 72,
          finding: 'Multi-line finding spanning two hunks',
        },
      ]);

      expect(result.lineComments).toEqual([
        expect.objectContaining({
          file: 'src/auth.ts',
          startLine: 45,
          line: 50,
        }),
      ]);
      expect(result.invalidLineComments).toEqual([
        expect.objectContaining({
          file: 'src/auth.ts',
          startLine: 30,
          line: 50,
        }),
        expect.objectContaining({
          file: 'src/auth.ts',
          startLine: 45,
          line: 72,
        }),
      ]);
    });

    it('routes comments with no line number to general comments', async () => {
      const result = await partition([
        {
          file: 'src/auth.ts',
          line: null,
          finding: 'File-only finding',
        },
      ]);

      expect(result.generalComments).toEqual([
        expect.objectContaining({
          file: 'src/auth.ts',
        }),
      ]);
      expect(result.lineComments).toEqual([]);
      expect(result.invalidLineComments).toEqual([]);
    });

    it('fails closed when the pull request head changed after scanning', async () => {
      mocks.pulls.get.mockResolvedValue({ data: { head: { sha: 'new-head' } } });

      await expect(
        partition([{ file: 'src/auth.ts', line: 50, finding: 'stale finding' }]),
      ).rejects.toThrow('Pull request head changed after scan');
    });
    it('rejects a diff from a retargeted pull request even when the head is unchanged', async () => {
      mocks.pulls.get.mockImplementation(async (options) => ({
        data: options?.mediaType
          ? mockDiff
          : { head: { sha: mockContext.sha }, base: { sha: 'c'.repeat(40) } },
      }));

      await expect(
        partition([{ file: 'src/auth.ts', line: 50, finding: 'Finding' }]),
      ).rejects.toThrow('Pull request base changed');
    });

    it('falls back to general comments when fetching the diff fails', async () => {
      mocks.pulls.get.mockImplementation(async (options) => {
        if (options?.mediaType) {
          throw new Error('Unavailable');
        }
        return { data: { head: { sha: 'abc123' }, base: { sha: 'b'.repeat(40) } } };
      });
      const comment = { file: 'src/auth.ts', line: 43, finding: 'Finding' };

      const result = await partition([comment]);

      expect(result.lineComments).toEqual([]);
      expect(result.invalidLineComments).toEqual([comment]);
      expect(mocks.core.warning).toHaveBeenCalledWith(
        'Failed to fetch PR diff for line validation: Unavailable',
      );
    });

    it('keeps quoted paths inline and does not mistake added content for a file header', async () => {
      const diff = String.raw`diff --git "a/src/tab\tfile.ts" "b/src/tab\tfile.ts"
--- "a/src/tab\tfile.ts"
+++ "b/src/tab\tfile.ts"
@@ -1 +1,2 @@
-old
+++ b/not-a-file.ts
+new
diff --git "a/src/caf\303\251.ts" "b/src/caf\303\251.ts"
--- "a/src/caf\303\251.ts"
+++ "b/src/caf\303\251.ts"
@@ -1 +1 @@
-old
+new
`;
      mocks.pulls.get.mockImplementation(async (options) => ({
        data: options?.mediaType
          ? diff
          : { head: { sha: 'abc123' }, base: { sha: 'b'.repeat(40) } },
      }));

      const result = await partition([
        { file: 'src/tab\tfile.ts', line: 2, finding: 'Tab filename' },
        { file: 'src/café.ts', line: 1, finding: 'UTF-8 filename' },
      ]);

      expect(result.lineComments).toEqual([
        { file: 'src/tab\tfile.ts', line: 2, finding: 'Tab filename' },
        { file: 'src/café.ts', line: 1, finding: 'UTF-8 filename' },
      ]);
      expect(result.invalidLineComments).toEqual([]);
      expect(result.generalComments).toEqual([]);
      expect(mocks.pulls.get).toHaveBeenCalledWith({
        owner: 'test-owner',
        repo: 'test-repo',
        pull_number: 123,
        mediaType: { format: 'diff' },
      });
    });
  });
});
