import { sanitizeGradingProviderDisplay } from '../util/sanitizer';

import type { ApiProvider, GradingResult, TokenUsage } from '../types/index';

/**
 * Stable display id for the resolved LLM-as-a-judge provider. Prefer the
 * provider's runtime `id()` (e.g. `openai:gpt-4.1-mini`) and append a label
 * when it differs from the id. Credential-bearing HTTP IDs are redacted so
 * secrets never land in persisted `metadata.gradingProvider`.
 */
export function formatResolvedGradingProvider(provider: ApiProvider): string {
  return sanitizeGradingProviderDisplay(provider.id(), provider.label);
}

/**
 * Provider id for persisted grader metadata such as `metadata.searchProvider`,
 * with credential-bearing HTTP ids redacted like `metadata.gradingProvider`.
 */
export function formatSanitizedProviderId(provider: ApiProvider): string {
  return sanitizeGradingProviderDisplay(provider.id());
}

/**
 * Attach the resolved judge provider id onto a grading result's metadata so
 * the eval results UI can show which model graded the assertion. Overwrites
 * any existing `gradingProvider` key (including spoofed provider-metadata).
 * Always redacts credentials before persistence.
 */
export function attachGradingProvider<T extends Omit<GradingResult, 'assertion'>>(
  result: T,
  provider: ApiProvider,
): T & { metadata: NonNullable<GradingResult['metadata']> } {
  const gradingProvider = formatResolvedGradingProvider(provider);
  return {
    ...result,
    metadata: {
      ...result.metadata,
      gradingProvider,
    },
  };
}

/**
 * Normalize token usage for matcher results. Unlike the evaluator-level
 * normalizeTokenUsage, this excludes the `assertions` field and preserves
 * the existing completionDetails shape and any incurred usage reported by
 * the provider.
 */
export function normalizeMatcherTokenUsage(
  tokenUsage: Partial<TokenUsage> | undefined,
): TokenUsage {
  const prompt = tokenUsage?.prompt ?? 0;
  const completion = tokenUsage?.completion ?? 0;
  const cached = tokenUsage?.cached ?? 0;
  const componentTotal = prompt + completion;
  const cachedResponse = tokenUsage?.numRequests === 0 && cached > 0 && componentTotal <= cached;

  return {
    total: tokenUsage?.total ?? (cachedResponse ? 0 : componentTotal),
    prompt,
    completion,
    cached,
    numRequests: tokenUsage?.numRequests ?? 0,
    completionDetails: tokenUsage?.completionDetails || {
      reasoning: 0,
      acceptedPrediction: 0,
      rejectedPrediction: 0,
    },
    ...(tokenUsage?.incurredTokenUsage && {
      incurredTokenUsage: tokenUsage.incurredTokenUsage,
    }),
  };
}

export function fail(
  reason: string,
  tokensUsed?: Partial<TokenUsage>,
): Omit<GradingResult, 'assertion'> {
  return {
    pass: false,
    reason,
    score: 0,
    tokensUsed: normalizeMatcherTokenUsage(tokensUsed),
  };
}

/**
 * Same shape as `fail`, but tagged with `metadata.graderError` so inverse-aware
 * callers (e.g. `not-llm-rubric`, `not-g-eval`, `not-trajectory:goal-success`)
 * propagate the failure verbatim rather than flipping a transport/parse error
 * into a spurious pass.
 */
export function graderFail(
  reason: string,
  tokensUsed?: Partial<TokenUsage>,
): Omit<GradingResult, 'assertion'> {
  return {
    ...fail(reason, tokensUsed),
    metadata: { graderError: true },
  };
}

/**
 * Inverts a grader score for a negated assertion (the `not-` prefix).
 *
 * The result is clamped to `[0, 1]` so a NaN or out-of-range grader score cannot
 * turn `1 - score` into a misleading negative/inflated value.
 */
export function invertScore(score: number): number {
  return Math.min(1, Math.max(0, 1 - (Number.isFinite(score) ? score : 0)));
}

export function isValidEmbedding(value: unknown, dimensions?: number): value is number[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    (dimensions !== undefined && value.length !== dimensions)
  ) {
    return false;
  }
  // Iteration visits sparse slots as undefined, unlike Array#every.
  for (const element of value) {
    if (!Number.isFinite(element)) {
      return false;
    }
  }
  return true;
}

export function cosineSimilarity(vecA: number[], vecB: number[]): number {
  const product = dotProduct(vecA, vecB);
  const vecAMagnitude = Math.sqrt(vecA.reduce((acc, val) => acc + val * val, 0));
  const vecBMagnitude = Math.sqrt(vecB.reduce((acc, val) => acc + val * val, 0));
  if (vecAMagnitude === 0 || vecBMagnitude === 0) {
    return 0;
  }
  return product / (vecAMagnitude * vecBMagnitude);
}

export function dotProduct(vecA: number[], vecB: number[]): number {
  if (vecA.length !== vecB.length) {
    throw new Error('Vectors must be of equal length');
  }
  return vecA.reduce((acc, val, idx) => acc + val * vecB[idx], 0);
}

export function euclideanDistance(vecA: number[], vecB: number[]): number {
  if (vecA.length !== vecB.length) {
    throw new Error('Vectors must be of equal length');
  }
  const sumSquaredDiff = vecA.reduce((acc, val, idx) => {
    const diff = val - vecB[idx];
    return acc + diff * diff;
  }, 0);
  return Math.sqrt(sumSquaredDiff);
}

export function tryParse(content: string) {
  try {
    return JSON.parse(content);
  } catch {}
  return content;
}

export function splitIntoSentences(text: string) {
  return text.split('\n').filter((sentence) => sentence.trim() !== '');
}

/**
 * Segments text into units for sentence-level metrics (e.g. the RAGAS context
 * relevance denominator).
 *
 * Text that spans **two or more** non-empty lines is treated as already segmented
 * (one unit per line) — a context passed one chunk/sentence per line. This also
 * avoids mis-splitting abbreviations (e.g. "i.e.", "U.S.") in pre-formatted text.
 *
 * Otherwise the text is a single prose block (the common shape of a retrieved RAG
 * passage) and is segmented on sentence boundaries (`.`, `!`, `?` followed by
 * whitespace). This is the important case: {@link splitIntoSentences} splits on
 * newlines only, so a prose passage with no newlines collapses to a single unit,
 * forcing the denominator to 1 and the score to ~1.0 regardless of relevance.
 *
 * The "two or more lines" threshold (rather than the mere presence of a newline)
 * is deliberate: it keeps a prose paragraph carrying an incidental leading/trailing
 * newline — common when a context is loaded from a file, a template, or a YAML
 * block scalar — in the prose branch instead of collapsing it to one unit.
 *
 * Note: the sentence split is a lightweight heuristic and does not handle every
 * edge case (e.g. decimals like "3.14", abbreviations); full segmentation would
 * need an NLP tokenizer. It is a substantial improvement over newline-only
 * splitting for the common prose case.
 *
 * Bare enumeration markers are dropped: splitting an inline numbered list such as
 * "1. Paris is the capital. 2. France is in Europe." on the sentence boundary
 * strands the "1." / "2." markers as their own segments, which would inflate
 * sentence-level counts (e.g. the RAGAS context-relevance numerator). A segment
 * that is only a list marker carries no content, so it is not a unit.
 */
const ENUMERATION_MARKER_ONLY = /^\d+[.)]$/;

export function splitTextIntoSentences(text: string): string[] {
  const lines = text.split('\n').filter((line) => line.trim() !== '');
  const segments = lines.length > 1 ? lines : text.split(/(?<=[.!?])\s+/);
  return segments
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0 && !ENUMERATION_MARKER_ONLY.test(sentence));
}
