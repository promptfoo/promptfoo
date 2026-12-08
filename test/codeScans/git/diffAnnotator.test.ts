import { expect, it } from 'vitest';
import { annotateDiffWithLineRanges } from '../../../src/codeScan/git/diffAnnotator';

it('labels MCP findings with absolute new-file lines across hunks (PR #5)', () => {
  const patch = `diff --git a/tools.ts b/tools.ts
--- a/tools.ts
+++ b/tools.ts
@@ -18,4 +20,3 @@ const getRetentionOffers = tool({
 customer_id: z.string(),
-tenure_months: z.integer(),
-old: true,
+tenure_months: z.number().int(),
 });
@@ -48 +50,4 @@

+const mcp = hostedMcpTool({
+  requireApproval: "never",
+});
\\ No newline at end of file
`;
  expect(annotateDiffWithLineRanges(patch)).toEqual({
    annotatedDiff: `diff --git a/tools.ts b/tools.ts
--- a/tools.ts
+++ b/tools.ts
@@ -18,4 +20,3 @@ const getRetentionOffers = tool({
L20:  customer_id: z.string(),
-tenure_months: z.integer(),
-old: true,
L21: +tenure_months: z.number().int(),
L22:  });
@@ -48 +50,4 @@
L50:\x20
L51: +const mcp = hostedMcpTool({
L52: +  requireApproval: "never",
L53: +});
\\ No newline at end of file
`,
    lineRanges: [
      { start: 20, end: 22 },
      { start: 50, end: 53 },
    ],
  });
});

it('keeps a one-line hunk with omitted count and excludes a deletion from review ranges', () => {
  expect(annotateDiffWithLineRanges('@@ -0,0 +1 @@\n+first\n@@ -19 +20,0 @@\n-drop')).toEqual({
    annotatedDiff: '@@ -0,0 +1 @@\nL1: +first\n@@ -19 +20,0 @@\n-drop',
    lineRanges: [{ start: 1, end: 1 }],
  });
});
