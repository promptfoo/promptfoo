/**
 * GitHub API Client
 *
 * Handles posting review comments via Octokit
 */

import * as core from '@actions/core';
import * as github from '@actions/github';
import {
  extractValidLineRanges,
  type FileLineRanges,
} from '../../src/codeScan/util/diffLineRanges';
import {
  type Comment,
  type FileChange,
  FileChangeStatus,
  type PullRequestContext,
} from '../../src/types/codeScan';

/**
 * Get GitHub context from the current workflow.
 * Supports both pull_request events and workflow_dispatch (with pr_number input).
 * @param token GitHub token (required for workflow_dispatch to fetch PR details)
 * @returns GitHub PR context
 */
export async function getGitHubContext(token: string): Promise<PullRequestContext> {
  const context = github.context;

  // For workflow_dispatch, read pr_number from event inputs
  if (context.eventName === 'workflow_dispatch') {
    const prNumberInput = (context.payload.inputs as Record<string, string> | undefined)?.pr_number;
    if (!prNumberInput) {
      throw new Error(
        'workflow_dispatch requires a pr_number input. Add inputs: { pr_number: { required: true } } to your workflow.',
      );
    }

    const prNumber = Number(prNumberInput);
    if (!/^[1-9]\d*$/.test(prNumberInput) || !Number.isSafeInteger(prNumber)) {
      throw new Error(`Invalid pr_number input: "${prNumberInput}"`);
    }

    const octokit = github.getOctokit(token);
    const { data: pr } = await octokit.rest.pulls.get({
      owner: context.repo.owner,
      repo: context.repo.repo,
      pull_number: prNumber,
    });

    return {
      owner: context.repo.owner,
      repo: context.repo.repo,
      number: pr.number,
      sha: pr.head.sha,
    };
  }

  // Otherwise, get context from pull_request event
  if (!context.payload.pull_request) {
    throw new Error(
      'This action requires a pull_request event or workflow_dispatch with pr_number input',
    );
  }

  return {
    owner: context.repo.owner,
    repo: context.repo.repo,
    number: context.payload.pull_request.number,
    sha: context.payload.pull_request.head.sha,
  };
}

/**
 * Get list of files changed in the PR
 * @param token GitHub token
 * @param context GitHub PR context
 * @returns Array of file changes
 */
export async function getPRFiles(
  token: string,
  context: PullRequestContext,
): Promise<FileChange[]> {
  const octokit = github.getOctokit(token);

  const { data: files } = await octokit.rest.pulls.listFiles({
    owner: context.owner,
    repo: context.repo,
    pull_number: context.number,
  });

  return files.map((file) => ({
    path: file.filename,
    status: file.status as FileChangeStatus,
  }));
}

/**
 * Fetch PR diff and extract valid line ranges for each file.
 * This is used to validate exact comment locations.
 */
async function getPRDiffRanges(
  octokit: ReturnType<typeof github.getOctokit>,
  context: PullRequestContext,
): Promise<FileLineRanges> {
  try {
    const { data: diff } = await octokit.rest.pulls.get({
      owner: context.owner,
      repo: context.repo,
      pull_number: context.number,
      mediaType: { format: 'diff' },
    });

    // The diff is returned as a string when using mediaType: { format: 'diff' }
    return extractValidLineRanges(diff as unknown as string);
  } catch (error) {
    core.warning(
      `Failed to fetch PR diff for line validation: ${error instanceof Error ? error.message : String(error)}`,
    );
    return new Map();
  }
}

export async function assertCurrentPRHead(
  octokit: Pick<ReturnType<typeof github.getOctokit>['rest'], 'pulls'>,
  context: PullRequestContext,
  expectedBaseSha?: string,
): Promise<string> {
  const { data: pr } = await octokit.pulls.get({
    owner: context.owner,
    repo: context.repo,
    pull_number: context.number,
  });
  if (pr.head.sha !== context.sha) {
    throw new Error('Pull request head changed after scan: ' + context.sha + ' -> ' + pr.head.sha);
  }
  if (expectedBaseSha !== undefined && pr.base.sha !== expectedBaseSha) {
    throw new Error('Pull request base changed during the scan. Run the scan again.');
  }
  return pr.base.sha;
}

// Keep exact finding locations. Out-of-diff findings become general comments instead
// of being moved onto unrelated code in a nearby hunk.
function isInlineCommentInDiff(comment: Comment, validRanges: FileLineRanges): boolean {
  const { file, line, startLine } = comment;
  if (!file || line == null) {
    return false;
  }

  // Both anchors must fall within one hunk. A same-line range uses a single anchor.
  const firstLine = Math.min(startLine ?? line, line);
  return (
    validRanges.get(file)?.some((range) => firstLine >= range.start && line <= range.end) ?? false
  );
}

/**
 * Validate review-comment locations against the current PR diff.
 * Comments that cannot be placed inline are returned separately for general posting with
 * their original locations preserved.
 */
export async function partitionReviewCommentsByDiff(
  token: string,
  context: PullRequestContext,
  comments: Comment[],
  baseSha: string,
): Promise<{
  lineComments: Comment[];
  generalComments: Comment[];
  invalidLineComments: Comment[];
}> {
  const octokit = github.getOctokit(token);
  const validRanges: FileLineRanges =
    comments.length > 0 ? await getPRDiffRanges(octokit, context) : new Map();
  await assertCurrentPRHead(octokit.rest, context, baseSha);
  const lineComments: Comment[] = [];
  const generalComments: Comment[] = [];
  const invalidLineComments: Comment[] = [];

  for (const comment of comments) {
    if (!comment.file || comment.line == null) {
      generalComments.push(comment);
      continue;
    }

    if (isInlineCommentInDiff(comment, validRanges)) {
      // Exact location is in the diff - keep it inline, unmodified.
      lineComments.push(comment);
    } else {
      core.warning(
        `Comment on ${comment.file}:${comment.line} is not on a line in the reviewed diff - posting as a general comment to preserve its location`,
      );
      invalidLineComments.push(comment);
    }
  }

  return { lineComments, generalComments, invalidLineComments };
}
