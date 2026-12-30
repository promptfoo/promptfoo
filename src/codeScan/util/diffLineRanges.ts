import { annotateDiffWithLineRanges } from '../git/diffAnnotator';
import { parseHunkHeader } from './diffHunkParser';

import type { LineRange } from '../../types/codeScan';

/**
 * Map of file paths to their valid line ranges in the diff
 */
export type FileLineRanges = Map<string, LineRange[]>;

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
