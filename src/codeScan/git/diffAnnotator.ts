import { type HunkHeader, parseHunkHeader } from '../util/diffHunkParser';

import type { LineRange } from '../../types/codeScan';

export interface AnnotationResult {
  annotatedDiff: string;
  lineRanges: LineRange[];
}

/**
 * Count visible new-file lines in each hunk. Use the actual patch contents
 * because hunk headers alone can overstate the range in a truncated patch.
 */
export function getDiffLineRanges(
  lines: string[],
  onVisibleLine?: (index: number, newLine: number) => void,
): LineRange[] {
  const ranges: LineRange[] = [];
  let hunk: HunkHeader | null = null;
  let nextLine = 0;

  function finishHunk() {
    if (hunk && hunk.newCount > 0 && hunk.newStart > 0 && nextLine > hunk.newStart) {
      ranges.push({ start: hunk.newStart, end: nextLine - 1 });
    }
  }

  for (const [index, line] of lines.entries()) {
    const header = parseHunkHeader(line);
    if (header) {
      finishHunk();
      hunk = header;
      nextLine = header.newStart;
      continue;
    }
    // Bare empty context is a real line. Only the final empty entry from
    // splitting on a trailing newline should be ignored.
    if (
      !hunk ||
      line.startsWith('-') ||
      line.startsWith('\\') ||
      (line === '' && index === lines.length - 1)
    ) {
      continue;
    }
    onVisibleLine?.(index, nextLine);
    nextLine++;
  }
  finishHunk();
  return ranges;
}

/** Label patch lines with absolute new-file line numbers for the scanner. */
export function annotateDiffWithLineRanges(patch: string): AnnotationResult {
  if (!patch || patch.trim() === '') {
    return { annotatedDiff: patch, lineRanges: [] };
  }
  const lines = patch.split('\n');
  const lineRanges = getDiffLineRanges(lines, (index, newLine) => {
    lines[index] = `L${newLine}: ${lines[index]}`;
  });
  return { annotatedDiff: lines.join('\n'), lineRanges };
}
