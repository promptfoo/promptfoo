import { expect, it } from 'vitest';
import { extractValidLineRanges } from '../../../src/codeScan/util/diffLineRanges';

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
