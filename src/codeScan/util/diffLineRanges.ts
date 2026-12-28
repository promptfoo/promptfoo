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

  const lines = unifiedDiff.split(/\r?\n/);
  let file: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('diff --git ')) {
      file = null;
    } else if (line.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ')) {
      file = decodeNewFilePath(lines[++i].slice(4));
    }

    const hunk = parseHunkHeader(line);
    if (!hunk) {
      continue;
    }
    // Consume source lines here, including changes that resemble ---/+++ headers.
    // A truncated diff must not make missing lines available for inline comments.
    let remaining = hunk.oldCount + hunk.newCount;
    let visible = 0;
    while (remaining > 0 && i + 1 < lines.length) {
      const next = lines[i + 1];
      if (next.startsWith('+') || next.startsWith('-')) {
        remaining--;
        if (next.startsWith('+')) {
          visible++;
        }
      } else if (next.startsWith(' ') || (next === '' && i + 2 < lines.length)) {
        remaining -= 2;
        visible++;
      } else if (!next.startsWith('\\')) {
        break;
      }
      i++;
    }
    if (file && hunk.newStart > 0 && hunk.newCount && visible) {
      const hunks = ranges.get(file) ?? [];
      hunks.push({
        start: hunk.newStart,
        end: hunk.newStart + Math.min(visible, hunk.newCount) - 1,
      });
      ranges.set(file, hunks);
    }
  }

  return ranges;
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
