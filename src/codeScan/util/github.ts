/**
 * GitHub Utilities
 *
 * Helper functions for GitHub integration.
 */

import {
  CodeScanSeverity,
  type Comment,
  formatSeverity,
  getSeverityRank,
} from '../../types/codeScan';

import type { ParsedGitHubPR } from '../../types/codeScan';

/**
 * Message prepended to review when no vulnerabilities are found
 */
export const ALL_CLEAR_MESSAGE = '👍 All Clear';

/**
 * Whether a finding can be posted to a pull request as either an inline or general comment.
 */
export function isPrPostableFinding(comment: Comment): boolean {
  return Boolean(comment.finding) && comment.severity !== CodeScanSeverity.NONE;
}

/**
 * Whether any findings can be posted to a pull request.
 */
export function hasPrPostableFindings(comments: Comment[]): boolean {
  return comments.some(isPrPostableFinding);
}

type InlineComment = Comment & { file: string; line: number };

function hasInlineCommentLocation(comment: Comment): comment is InlineComment {
  return (
    Boolean(comment.file) &&
    comment.line != null &&
    Number.isInteger(comment.line) &&
    comment.line > 0
  );
}

/**
 * Parse GitHub PR string
 *
 * @param prString - GitHub PR string in format: owner/repo#number (e.g., promptfoo/promptfoo#123)
 * @returns Parsed PR object or null if invalid format
 */
export function parseGitHubPr(prString: string): ParsedGitHubPR | null {
  const match = prString.match(/^([^/]+)\/([^#]+)#(\d+)$/);
  if (!match) {
    return null;
  }

  const [, owner, repo, prNumber] = match;
  return {
    owner,
    repo,
    number: parseInt(prNumber, 10),
  };
}

/**
 * Prepare comments and review body for GitHub posting
 *
 * Sorts comments, filters by type, and constructs the review body with
 * "All Clear" message and severity threshold when appropriate.
 *
 * @param comments - Array of comments to prepare
 * @param review - Optional review summary text
 * @param minimumSeverity - Optional minimum severity threshold (e.g., 'medium')
 * @returns Prepared comments and review body ready for GitHub posting
 */
export function prepareComments(
  comments: Comment[],
  review?: string,
  minimumSeverity?: string,
): {
  lineComments: InlineComment[];
  generalComments: Comment[];
  reviewBody: string;
} {
  // Sort comments by severity (descending: critical > high > medium > low)
  const sortedComments = [...comments].sort((a, b) => {
    const rankA = a.severity ? getSeverityRank(a.severity) : 0;
    const rankB = b.severity ? getSeverityRank(b.severity) : 0;
    return rankB - rankA;
  });

  // Only findings with a valid line can become inline review comments. File-only and
  // fileless findings remain useful, but must go through the general-comment path.
  const postableComments = sortedComments.filter(isPrPostableFinding);
  const lineComments = postableComments.filter(hasInlineCommentLocation);
  const generalComments = postableComments.filter((comment) => !hasInlineCommentLocation(comment));

  // Check if we only have "none" severity comments (i.e., no real vulnerabilities)
  const hasOnlyNoneSeverity =
    comments.length > 0 && comments.every((c) => c.severity === CodeScanSeverity.NONE);

  // Construct review body
  let reviewBody = review || '';

  // If no real vulnerabilities, prepend "All Clear" to review
  if (hasOnlyNoneSeverity && reviewBody) {
    reviewBody = `${ALL_CLEAR_MESSAGE}\n\n${reviewBody}`;
  }

  // Append minimum severity threshold if provided
  if (minimumSeverity && reviewBody) {
    const severityFormatted = formatSeverity(minimumSeverity as CodeScanSeverity, 'plain');
    reviewBody += `\n\n<sub>Minimum severity threshold: ${severityFormatted} | To re-scan after changes, comment \`@promptfoo-scanner\`</sub>`;
    reviewBody += `\n<sub>[Learn more](https://www.promptfoo.dev/docs/code-scanning/)</sub>`;
  }

  return {
    lineComments,
    generalComments,
    reviewBody,
  };
}
