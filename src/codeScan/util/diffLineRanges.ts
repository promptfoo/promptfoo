/**
 * Diff Line Range Extractor
 *
 * Utilities for extracting valid line ranges from unified diffs and
 * clamping comment line numbers to valid positions for GitHub PR reviews.
 *
 * GitHub PR review comments can only be placed on lines that appear in the diff
 * (changed lines + context lines). This module helps validate and adjust line
 * numbers to ensure comments can be posted successfully.
 */

import { annotateDiffWithLineRanges } from '../git/diffAnnotator';
import { parseHunkHeader } from './diffHunkParser';

import type { LineRange } from '../../types/codeScan';

/**
 * Map of file paths to their valid line ranges in the diff
 */
export type FileLineRanges = Map<string, LineRange[]>;

/**
 * Result of clamping a comment's line range
 */
export interface ClampedLines {
  startLine: number | null;
  line: number;
}

/**
 * Extract valid line ranges from a unified diff.
 *
 * Parses a multi-file unified diff (like what GitHub returns for a PR)
 * and extracts the valid line ranges for each file. These ranges represent
 * lines that can receive PR review comments.
 *
 * @param unifiedDiff - Full unified diff string (may contain multiple files)
 * @returns Map of file paths to their valid line ranges in the NEW file
 *
 * @example
 * ```typescript
 * const diff = `diff --git a/src/foo.ts b/src/foo.ts
 * --- a/src/foo.ts
 * +++ b/src/foo.ts
 * @@ -10,3 +10,3 @@
 *    context
 * -  removed
 * +  added
 *    context`;
 *
 * const ranges = extractValidLineRanges(diff);
 * // Map { 'src/foo.ts' => [{ start: 10, end: 12 }] }
 * ```
 */
export function extractValidLineRanges(unifiedDiff: string): FileLineRanges {
  const ranges: FileLineRanges = new Map();

  for (const patch of splitFilePatches(unifiedDiff)) {
    // Only file headers before the first hunk identify the path. Added source
    // text can itself look like a +++ header, so never search inside a hunk.
    const lines = patch.split('\n');
    const hunkStart = lines.findIndex((line) => line.startsWith('@@ '));
    const headers = hunkStart === -1 ? lines : lines.slice(0, hunkStart);
    const header = headers.find((line) => line.startsWith('+++ '))?.slice(4);
    const filePath = header && decodeNewFilePath(header);
    if (!filePath) {
      continue;
    }

    const { lineRanges } = annotateDiffWithLineRanges(patch);
    if (lineRanges.length > 0) {
      ranges.set(filePath, lineRanges);
    }
  }

  return ranges;
}

function* splitFilePatches(diff: string): Generator<string> {
  const lines = diff.split('\n');
  let start = 0;
  let remaining = 0;
  for (const [index, line] of lines.entries()) {
    // Unified diffs may omit Git's section markers. Only recognize their
    // ---/+++ header pair outside a hunk, where it cannot be source content.
    if (
      line.startsWith('diff --git ') ||
      (remaining === 0 && line.startsWith('--- ') && lines[index + 1]?.startsWith('+++ '))
    ) {
      if (index > start) {
        yield `${lines.slice(start, index).join('\n')}\n`;
      }
      start = index;
      remaining = 0;
    }
    const hunk = parseHunkHeader(line);
    if (hunk) {
      remaining = hunk.oldCount + hunk.newCount;
    } else if (remaining > 0 && !line.startsWith('\\')) {
      remaining = Math.max(0, remaining - (line.startsWith('+') || line.startsWith('-') ? 1 : 2));
    }
  }
  yield lines.slice(start).join('\n');
}

function decodeNewFilePath(rawHeader: string): string | null {
  // Git appends a tab to unquoted paths containing spaces. Literal tabs in
  // filenames are always escaped inside a quoted path.
  const header = rawHeader.split('\t', 1)[0];
  let filePath = header;
  if (header.startsWith('"')) {
    if (!header.endsWith('"')) {
      return null;
    }
    const body = header.slice(1, -1);
    const parts = [...body.matchAll(/\\([0-3][0-7]{2})|\\(.)|([^"\\]+)/gs)];
    const escapes: Record<string, string> = {
      a: '\x07',
      b: '\b',
      f: '\f',
      n: '\n',
      r: '\r',
      t: '\t',
      v: '\v',
      '"': '"',
      '\\': '\\',
    };
    if (
      parts.map((part) => part[0]).join('') !== body ||
      parts.some(([, , escaped]) => escaped !== undefined && escapes[escaped] === undefined)
    ) {
      return null;
    }
    const bytes = parts.map(([, octal, escaped, text]) =>
      octal ? Buffer.from([Number.parseInt(octal, 8)]) : Buffer.from(text ?? escapes[escaped]),
    );
    // Git quotes UTF-8 bytes as octal, which JSON string decoding cannot handle.
    filePath = Buffer.concat(bytes).toString('utf8');
  }
  return filePath.startsWith('b/') ? filePath.slice(2) : null;
}

// Keep a visible end line, otherwise anchor at the preceding hunk (or the first
// hunk when the finding precedes the diff). Equally valid hunks can overlap.
function clampLine(line: number, ranges: readonly LineRange[]): number {
  let first = Infinity;
  let previous = 0;
  for (const { start, end } of ranges) {
    if (line >= start && line <= end) {
      return line;
    }
    first = Math.min(first, start);
    if (end < line) {
      previous = Math.max(previous, end);
    }
  }
  return previous || first;
}

/** Return null if an inline comment cannot be placed in the diff. */
export function clampCommentLines(
  filepath: string,
  startLine: number | null | undefined,
  endLine: number | null | undefined,
  ranges: FileLineRanges,
): ClampedLines | null {
  const fileRanges = ranges.get(filepath);
  if (!fileRanges?.length || endLine == null) {
    return null;
  }

  const line = clampLine(endLine, fileRanges);
  if (startLine == null) {
    return { startLine: null, line };
  }

  const start = clampLine(startLine, fileRanges);
  return {
    // GitHub rejects a multi-line review spanning separate hunks.
    startLine:
      start < line && fileRanges.some((range) => range.start <= start && line <= range.end)
        ? start
        : null,
    line,
  };
}
