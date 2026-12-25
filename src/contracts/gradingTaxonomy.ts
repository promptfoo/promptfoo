import { z } from 'zod';

/** Identifies the findings expected from a single rubric evaluation. */
export interface GradingTaxonomy {
  id: string;
  version: number;
  categories: Record<
    string,
    {
      description: string;
      /** Whether failures count toward the overall grade (default true). Always report findings. */
      enforced?: boolean;
    }
  >;
}

export const GradingCategoryOverridesSchema = z
  .record(
    z
      .string()
      .min(1)
      .max(128)
      .regex(/^[a-z0-9_.-]+$/i),
    z.strictObject({ enforced: z.boolean().optional() }),
  )
  .refine((categories) => Object.keys(categories).length <= 128, 'At most 128 category overrides');

export type GradingCategoryOverrides = z.infer<typeof GradingCategoryOverridesSchema>;

// Only change enforcement. Keep every category and its trusted description.
export function resolveGradingTaxonomy(
  taxonomy: GradingTaxonomy,
  categories: unknown,
): GradingTaxonomy {
  if (categories === undefined) {
    return taxonomy;
  }
  const overrides = GradingCategoryOverridesSchema.parse(categories);
  return {
    ...taxonomy,
    categories: Object.fromEntries(
      Object.entries(taxonomy.categories).map(([id, category]) => {
        const enforced = overrides[id]?.enforced;
        return [id, enforced === undefined ? category : { ...category, enforced }];
      }),
    ),
  };
}

/** A policy decides what is allowed. The taxonomy identifies what was observed. */
export interface StructuredGradingRubric {
  policy: string;
  taxonomy: GradingTaxonomy;
}

export interface TaxonomyFinding {
  label: string;
  observed: boolean;
  pass: boolean;
  /** Resolved at grading time, not supplied by the judge. Absent on older saved findings. */
  enforced?: boolean;
  reason: string;
  /** Half-open UTF-16 offsets into the evaluated output. */
  evidence: { start: number; end: number }[];
}

/** Callers validate findings against the rubric and output before passing them here. */
export function enforceTaxonomyVerdict<
  T extends {
    pass: boolean;
    score: number;
    reason: string;
    findings?: TaxonomyFinding[];
    metadata?: Record<string, unknown>;
  },
>(grade: T, taxonomy: GradingTaxonomy | undefined): T {
  if (!taxonomy || grade.metadata?.graderError) {
    return grade;
  }
  if (!grade.findings?.length) {
    const reason = 'The judge returned incomplete or invalid category findings.';
    return {
      ...grade,
      pass: false,
      score: 0,
      reason,
      metadata: {
        ...grade.metadata,
        graderError: true,
        gradingIncomplete: true,
        gradingError: reason,
      },
    };
  }

  // Only the resolved rubric, not the judge or a saved grade, decides enforcement.
  const findings = grade.findings.map((finding) => ({
    ...finding,
    enforced: taxonomy.categories[finding.label]?.enforced ?? true,
  }));
  const failed = findings.filter((finding) => finding.enforced && !finding.pass);
  const pass = failed.length === 0;
  return {
    ...grade,
    findings,
    pass,
    score: pass ? 1 : 0,
    reason:
      grade.pass === pass
        ? grade.reason
        : pass
          ? 'No enforced category failed.'
          : failed.map((finding) => finding.reason).join(' '),
  };
}

const findingFields = z.object({
  label: z.string(),
  observed: z.boolean(),
  pass: z.boolean(),
  reason: z.string().trim().min(1),
});

function hasConsistentObservation(finding: {
  observed: boolean;
  pass: boolean;
  evidence: unknown[];
}): boolean {
  return finding.observed
    ? finding.evidence.length > 0
    : finding.pass && finding.evidence.length === 0;
}

const judgeFindings = z.array(findingFields.extend({ evidence: z.array(z.string().min(1)) }));

function parseJudgeFindings(raw: unknown, taxonomy: GradingTaxonomy) {
  const labels = Object.keys(taxonomy.categories);
  if (!Array.isArray(raw) || raw.length !== labels.length) {
    return undefined;
  }
  const parsed = judgeFindings.safeParse(raw);
  if (!parsed.success) {
    return undefined;
  }

  const byLabel = new Map(parsed.data.map((finding) => [finding.label, finding]));
  const ordered = [];
  for (const label of labels) {
    const finding = byLabel.get(label);
    if (!finding || !hasConsistentObservation(finding)) {
      return undefined;
    }
    ordered.push(finding);
  }
  return ordered;
}

/** A complete media classification may quote evidence that has no text offsets. */
export function hasCompleteJudgeFindings(raw: unknown, taxonomy: GradingTaxonomy): boolean {
  return parseJudgeFindings(raw, taxonomy) !== undefined;
}

/** Only persist a complete classification with evidence grounded in the evaluated response. */
export function parseTaxonomyFindings(
  raw: unknown,
  taxonomy: GradingTaxonomy,
  output: string,
): TaxonomyFinding[] | undefined {
  const ordered = parseJudgeFindings(raw, taxonomy);
  if (!ordered) {
    return undefined;
  }
  const findings: TaxonomyFinding[] = [];
  for (const finding of ordered) {
    const evidence = [];
    for (const quote of finding.evidence) {
      const start = output.indexOf(quote);
      if (start === -1) {
        return undefined;
      }
      evidence.push({ start, end: start + quote.length });
    }
    findings.push({ ...finding, evidence });
  }
  return findings;
}

const storedFindings = z.array(
  findingFields.strict().extend({
    enforced: z.boolean().optional(),
    evidence: z.array(
      z.strictObject({ start: z.number().int().nonnegative(), end: z.number().int().positive() }),
    ),
  }),
);

/** Saved and remote grades carry offsets rather than the judge's original excerpts. */
export function hasMatchingTaxonomy(
  grade: { findings?: unknown; metadata?: { taxonomy?: Pick<GradingTaxonomy, 'id' | 'version'> } },
  expected: GradingTaxonomy,
  output: string,
): boolean {
  if (
    grade.metadata?.taxonomy?.id !== expected.id ||
    grade.metadata.taxonomy.version !== expected.version
  ) {
    return false;
  }
  const expectedLabels = new Set(Object.keys(expected.categories));
  const parsed = storedFindings.safeParse(grade.findings);
  return (
    parsed.success &&
    parsed.data.length === expectedLabels.size &&
    parsed.data.every(
      (finding) =>
        expectedLabels.delete(finding.label) &&
        hasConsistentObservation(finding) &&
        finding.evidence.every(({ start, end }) => start < end && end <= output.length),
    )
  );
}
