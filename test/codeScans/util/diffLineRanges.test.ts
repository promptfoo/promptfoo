import { expect, it } from 'vitest';
import {
  clampCommentLines,
  extractValidLineRanges,
} from '../../../src/codeScan/util/diffLineRanges';

it.each([
  '"b/missing-quote.ts',
  String.raw`"b/unknown\q.ts"`,
  String.raw`"b/invalid\777.ts"`,
  '"b/unescaped"quote.ts"',
  '"b/trailing\\"',
])('does not map malformed quoted header %s', (header) => {
  const diff = `diff --git a/example b/example\n--- a/example\n+++ ${header}\n@@ -1 +1 @@\n-old\n+new\n`;

  expect(extractValidLineRanges(diff)).toEqual(new Map());
});

it('keeps overlapping lines visible without spanning separate hunks', () => {
  const hunks = [
    { start: 30, end: 32 },
    { start: 12, end: 18 },
    { start: 10, end: 19 },
    { start: 12, end: 15 },
  ];
  Object.freeze(hunks);
  const ranges = new Map([['file.ts', hunks]]);

  expect(clampCommentLines('file.ts', 8, 19, ranges)).toEqual({ startLine: 10, line: 19 });
  expect(clampCommentLines('file.ts', 15, 24, ranges)).toEqual({ startLine: 15, line: 19 });
  expect(clampCommentLines('file.ts', 24, 31, ranges)).toEqual({ startLine: null, line: 31 });
});

it.each(['\n', '\r\n'])('limits a truncated hunk to visible lines with %j line endings', (eol) => {
  const diff = ['--- a/f', '+++ b/f', '@@ -0,0 +1,3 @@', '+one', '...', ''].join(eol);
  expect(extractValidLineRanges(diff).get('f')).toEqual([{ start: 1, end: 1 }]);
});
