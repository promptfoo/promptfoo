import { z } from 'zod';

const Text = z.string().min(1);
const NullableText = Text.nullable();
const Count = z.number().int().nonnegative();
const Amount = z.number().finite().nonnegative();

/** Portable, provider-normalized evidence. Null means unreported, never zero. */
export const CodexSecurityResultSchema = z.object({
  version: z.literal(1),
  source: z.object({
    kind: z.enum(['sdk', 'saved-report']),
    file: Text.optional(),
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    // Recorded evidence of mock execution; false does not authenticate an imported report.
    mocked: z.boolean(),
  }),
  operation: z
    .enum(['security-scan', 'deep-security-scan', 'security-diff-scan', 'validation'])
    .nullable(),
  status: z.enum(['completed', 'failed', 'canceled', 'interrupted', 'unknown']),
  error: NullableText,
  scanId: NullableText,
  model: NullableText,
  versions: z.object({ sdk: NullableText, plugin: NullableText }),
  coverage: z.object({
    completeness: z.enum(['complete', 'partial', 'unknown']),
    mode: NullableText,
  }),
  findings: z
    .object({
      total: Count,
      bySeverity: z.object({
        critical: Count,
        high: Count,
        medium: Count,
        low: Count,
        informational: Count,
        unknown: Count,
      }),
    })
    .nullable(),
  validation: z
    .object({ disposition: z.enum(['reportable', 'suppressed', 'not_applicable', 'deferred']) })
    .nullable(),
  cost: z
    .object({
      // API-equivalent short-context estimate, not actual billing or import cost.
      baselineUsd: Amount.nullable(),
      range: z.object({ minUsd: Amount, maxUsd: Amount.nullable() }).nullable(),
      pricing: z
        .object({
          source: NullableText,
          asOf: NullableText,
          serviceTier: NullableText,
          context: NullableText,
        })
        .nullable(),
    })
    .nullable(),
  // Whole operation duration from recorded start/end timestamps, never a turn or file-read timer.
  elapsedMs: Amount.nullable(),
  usage: z
    .object({
      input: Count.nullable(),
      output: Count.nullable(),
      cachedInput: Count.nullable(),
      cacheWriteInput: Count.nullable(),
      total: Count.nullable(),
    })
    .nullable(),
  target: z
    .object({
      kind: NullableText,
      id: NullableText,
      displayName: NullableText,
      revision: NullableText,
      baseRevision: NullableText,
      headRevision: NullableText,
      snapshotDigest: NullableText,
    })
    .nullable(),
  scope: z
    .object({
      includePaths: z.array(Text).nullable(),
      excludePaths: z.array(Text).nullable(),
      summary: NullableText,
      limitations: z.array(Text),
    })
    .nullable(),
  review: z.object({ excludedPaths: z.array(Text) }).optional(),
  warnings: z.array(Text),
  // Optional for older saved results. Observed never means a complete SDK warning stream.
  diagnostics: z
    .object({
      phase: z.enum(['configuration', 'setup', 'scan', 'validation', 'import']).nullable(),
      warningAvailability: z.enum(['unknown', 'observed']),
    })
    .optional(),
  artifacts: z.array(
    z.object({
      kind: z.enum([
        'scanDir',
        'outputDir',
        'reportPath',
        'manifestPath',
        'findingsPath',
        'coveragePath',
        'sarifPath',
        'artifactsDir',
      ]),
      path: Text,
    }),
  ),
});

export type CodexSecurityResult = z.infer<typeof CodexSecurityResultSchema>;

/** Portable replay evidence; payload binding identifies contents, not authenticity. */
export const CodexSecurityReplaySchema = z
  .object({
    documentType: z.literal('promptfoo.codex-security-replay'),
    schemaVersion: z.literal(1),
    payload: z.record(z.string(), z.unknown()).nullable(),
    // SHA-256 of UTF-8 JSON.stringify(payload), or null when publication failed.
    payloadSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    result: CodexSecurityResultSchema,
  })
  .strict();

export type CodexSecurityReplay = z.infer<typeof CodexSecurityReplaySchema>;
