import { serializeContext } from '../assertions/contextUtils';
import { withCacheNamespace } from '../cache';
import {
  ANSWER_RELEVANCY_GENERATE,
  CONTEXT_FAITHFULNESS_LONGFORM,
  CONTEXT_FAITHFULNESS_NLI_STATEMENTS,
  CONTEXT_RECALL,
  CONTEXT_RECALL_ATTRIBUTED_TOKEN,
  CONTEXT_RECALL_NOT_ATTRIBUTED_TOKEN,
  CONTEXT_RELEVANCE,
  CONTEXT_RELEVANCE_BAD,
} from '../prompts/index';
import { getDefaultProviders } from '../providers/defaults';
import invariant from '../util/invariant';
import { accumulateTokenUsage } from '../util/tokenUsageUtils';
import {
  callEmbeddingProvider,
  callGradingProvider,
  callProviderWithContext,
  getAndCheckProvider,
} from './providers';
import { loadRubricPrompt, renderLlmRubricPrompt } from './rubric';
import {
  cosineSimilarity,
  graderFail,
  isValidEmbedding,
  normalizeMatcherTokenUsage,
  splitIntoSentences,
  splitTextIntoSentences,
  tryParse,
} from './shared';

import type { CallApiContextParams, GradingConfig, GradingResult, VarValue } from '../types/index';

export async function matchesAnswerRelevance(
  input: string,
  output: string,
  threshold: number,
  grading?: GradingConfig,
  providerCallContext?: CallApiContextParams,
): Promise<Omit<GradingResult, 'assertion'>> {
  const defaults = await getDefaultProviders(undefined, { needsEmbeddings: true });
  const embeddingProvider = await getAndCheckProvider(
    'embedding',
    grading?.provider,
    defaults.embeddingProvider,
    'answer relevancy check',
  );
  const textProvider = await getAndCheckProvider(
    'text',
    grading?.provider,
    defaults.gradingProvider,
    'answer relevancy check',
  );

  const tokensUsed = normalizeMatcherTokenUsage(undefined);

  // Hoist rubric loading and output parsing out of the loop
  const rubricPrompt = await loadRubricPrompt(grading?.rubricPrompt, ANSWER_RELEVANCY_GENERATE);
  const parsedOutput = tryParse(output);
  const promptText = await renderLlmRubricPrompt(rubricPrompt, { answer: parsedOutput });

  const candidateQuestions: string[] = [];
  for (let i = 0; i < 3; i++) {
    // TODO(ian): Parallelize
    // Each sample uses its own cache namespace. Otherwise the identical prompt hits the
    // cache and every question after the first is a copy of it.
    const resp = await withCacheNamespace(
      i === 0 ? undefined : `answer-relevance:sample:${i}`,
      () =>
        callProviderWithContext(
          textProvider,
          promptText,
          'answer-relevance',
          { answer: parsedOutput },
          providerCallContext,
        ),
    );
    accumulateTokenUsage(tokensUsed, resp.tokenUsage);
    if (resp.error || !resp.output) {
      return graderFail(resp.error || 'No output', tokensUsed);
    }

    invariant(
      typeof resp.output === 'string',
      'answer relevancy check produced malformed response',
    );
    candidateQuestions.push(resp.output);
  }

  invariant(
    typeof embeddingProvider.callEmbeddingApi === 'function',
    `Provider ${embeddingProvider.id()} must implement callEmbeddingApi for similarity check`,
  );

  const inputEmbeddingResp = await callGradingProvider(
    embeddingProvider,
    'answer-relevance.embedding',
    (context) => callEmbeddingProvider(embeddingProvider, input, context),
    { callContext: providerCallContext, operationName: 'embeddings' },
  );
  accumulateTokenUsage(tokensUsed, inputEmbeddingResp.tokenUsage);
  if (inputEmbeddingResp.error || !isValidEmbedding(inputEmbeddingResp.embedding)) {
    return graderFail(inputEmbeddingResp.error || 'Invalid input embedding', tokensUsed);
  }
  const inputEmbedding = inputEmbeddingResp.embedding;

  const similarities: number[] = [];
  const questionsWithScores: { question: string; similarity: number }[] = [];

  for (const question of candidateQuestions) {
    const resp = await callGradingProvider(
      embeddingProvider,
      'answer-relevance.embedding',
      (context) => callEmbeddingProvider(embeddingProvider, question, context),
      { callContext: providerCallContext, operationName: 'embeddings' },
    );
    accumulateTokenUsage(tokensUsed, resp.tokenUsage);
    if (resp.error || !isValidEmbedding(resp.embedding, inputEmbedding.length)) {
      return graderFail(resp.error || 'Invalid question embedding', tokensUsed);
    }
    const questionSimilarity = cosineSimilarity(inputEmbedding, resp.embedding);
    if (!Number.isFinite(questionSimilarity)) {
      return graderFail('Invalid embedding similarity', tokensUsed);
    }
    similarities.push(questionSimilarity);
    questionsWithScores.push({ question, similarity: questionSimilarity });
  }

  const similarity = similarities.reduce((a, b) => a + b, 0) / similarities.length;
  const pass = similarity >= threshold - Number.EPSILON;
  const greaterThanReason = `Relevance ${similarity.toFixed(
    2,
  )} is greater than threshold ${threshold}`;
  const lessThanReason = `Relevance ${similarity.toFixed(2)} is less than threshold ${threshold}`;

  const metadata = {
    generatedQuestions: questionsWithScores,
    averageSimilarity: similarity,
    threshold,
  };

  if (pass) {
    return {
      pass: true,
      score: similarity,
      reason: greaterThanReason,
      tokensUsed,
      metadata,
    };
  }
  return {
    pass: false,
    score: similarity,
    reason: lessThanReason,
    tokensUsed,
    metadata,
  };
}

export async function matchesContextRecall(
  context: string | string[],
  groundTruth: string,
  threshold: number,
  grading?: GradingConfig,
  vars?: Record<string, VarValue>,
  providerCallContext?: CallApiContextParams,
): Promise<Omit<GradingResult, 'assertion'>> {
  const textProvider = await getAndCheckProvider(
    'text',
    grading?.provider,
    (await getDefaultProviders()).gradingProvider,
    'context recall check',
  );

  const contextString = serializeContext(context);

  const rubricPrompt = await loadRubricPrompt(grading?.rubricPrompt, CONTEXT_RECALL);
  const promptText = await renderLlmRubricPrompt(rubricPrompt, {
    ...(vars || {}),
    context: contextString,
    groundTruth,
  });

  const resp = await callProviderWithContext(
    textProvider,
    promptText,
    'context-recall',
    {
      ...(vars || {}),
      context: contextString,
      groundTruth,
    },
    providerCallContext,
  );
  if (resp.error || !resp.output) {
    return graderFail(resp.error || 'No output', resp.tokenUsage);
  }

  invariant(typeof resp.output === 'string', 'context-recall produced malformed response');

  // Filter to only include lines that contain attribution markers.
  // This handles cases where LLMs add preamble text before the classification list.
  // See: https://github.com/promptfoo/promptfoo/issues/1506
  const attributedTokenLower = CONTEXT_RECALL_ATTRIBUTED_TOKEN.toLowerCase();
  const notAttributedTokenLower = CONTEXT_RECALL_NOT_ATTRIBUTED_TOKEN.toLowerCase();
  const sentences = splitIntoSentences(resp.output).filter((line) => {
    const lowerLine = line.toLowerCase();
    return lowerLine.includes(attributedTokenLower) || lowerLine.includes(notAttributedTokenLower);
  });

  const sentenceAttributions: { sentence: string; attributed: boolean }[] = [];
  let numerator = 0;

  for (const sentence of sentences) {
    // Case-insensitive check for attribution - handles [ATTRIBUTED], [Attributed], etc.
    const lowerSentence = sentence.toLowerCase();
    const isAttributed =
      !lowerSentence.includes(notAttributedTokenLower) &&
      lowerSentence.includes(attributedTokenLower);
    if (isAttributed) {
      numerator++;
    }
    // Extract the actual sentence content without the classification part
    const sentenceMatch = sentence.match(/^\d+\.\s*([^\.]+\.)/);
    const cleanSentence = sentenceMatch ? sentenceMatch[1].trim() : sentence.split('.')[0].trim();
    sentenceAttributions.push({
      sentence: cleanSentence,
      attributed: isAttributed,
    });
  }

  // A well-formed recall response classifies every answer sentence with
  // [Attributed] / [Not Attributed]. Nonempty output with no classification
  // lines at all -- a refusal, an apology, an out-of-format explanation -- is a
  // malformed grading attempt, not a genuine 0.00 recall verdict. Tag it as a
  // grader error so inverse assertions cannot turn it into a spurious pass.
  if (sentences.length === 0) {
    return {
      pass: false,
      score: 0,
      reason: 'Grader returned no [Attributed]/[Not Attributed] classifications',
      tokensUsed: normalizeMatcherTokenUsage(resp.tokenUsage),
      metadata: {
        sentenceAttributions: [],
        totalSentences: 0,
        attributedSentences: 0,
        score: 0,
        graderError: true,
      },
    };
  }

  const score = numerator / sentences.length;
  const pass = score >= threshold - Number.EPSILON;

  const metadata = {
    sentenceAttributions,
    totalSentences: sentences.length,
    attributedSentences: numerator,
    score,
  };

  return {
    pass,
    score,
    reason: pass
      ? `Recall ${score.toFixed(2)} is >= ${threshold}`
      : `Recall ${score.toFixed(2)} is < ${threshold}`,
    tokensUsed: normalizeMatcherTokenUsage(resp.tokenUsage),
    metadata,
  };
}

export async function matchesContextRelevance(
  question: string,
  context: string | string[],
  threshold: number,
  grading?: GradingConfig,
  providerCallContext?: CallApiContextParams,
): Promise<Omit<GradingResult, 'assertion'>> {
  const textProvider = await getAndCheckProvider(
    'text',
    grading?.provider,
    (await getDefaultProviders()).gradingProvider,
    'context relevance check',
  );

  const contextString = serializeContext(context);

  const rubricPrompt = await loadRubricPrompt(grading?.rubricPrompt, CONTEXT_RELEVANCE);
  const promptText = await renderLlmRubricPrompt(rubricPrompt, {
    context: contextString,
    query: question,
  });

  const resp = await callProviderWithContext(
    textProvider,
    promptText,
    'context-relevance',
    {
      context: contextString,
      query: question,
    },
    providerCallContext,
  );
  if (resp.error || !resp.output) {
    return graderFail(resp.error || 'No output', resp.tokenUsage);
  }

  invariant(typeof resp.output === 'string', 'context-relevance produced malformed response');

  // The context is segmented into "units": chunks if provided, otherwise — for a
  // string — by line when it is already segmented (multiple non-empty lines) or by
  // sentence when it is a single prose block. A retrieved context is typically a
  // single paragraph with no newlines; splitting on newlines alone would yield one
  // unit, forcing the score to ~1.0 regardless of relevance.
  const contextIsPreSegmented =
    Array.isArray(context) || context.split('\n').filter((line) => line.trim() !== '').length > 1;
  const contextUnits = Array.isArray(context)
    ? context.filter((chunk) => chunk.trim().length > 0)
    : splitTextIntoSentences(context);
  const totalContextUnits = contextUnits.length;

  // Numerator (relevant units): segment the grader output into the SAME kind of
  // units as the context so the two are comparable — by line when the context is
  // pre-segmented (chunk array or multi-line), otherwise by sentence. The grader
  // echoes relevant sentences verbatim; for a prose context that is continuous
  // text with no newlines, so counting by line alone would treat a multi-sentence
  // answer as one unit and undercount relevance (e.g. echoing the whole context
  // would score 1/N instead of 1.0).
  const insufficientInformation = resp.output.includes(CONTEXT_RELEVANCE_BAD);
  const segmentRelevant = contextIsPreSegmented ? splitIntoSentences : splitTextIntoSentences;
  const segments = insufficientInformation ? [] : segmentRelevant(resp.output);

  // Only count segments whose sentences are quoted from the context. A grader line can
  // join nonadjacent sentences from a chunk, but still counts as one selected unit.
  // Dedupe on normalized text so reformatted repeats count once.
  const normalizeForComparison = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();
  const contextNormalized = normalizeForComparison(contextString);
  const quotedSegments = new Map<string, string>();
  for (const segment of segments) {
    // A list marker needs following whitespace; otherwise preserve numbers like 1.2 and -5.
    const key = normalizeForComparison(segment.replace(/^\s*(?:\d+[.)]|[-*])\s+/, ''));
    const sentences = splitTextIntoSentences(key);
    if (
      sentences.length > 0 &&
      sentences.every((sentence) => contextNormalized.includes(sentence)) &&
      !quotedSegments.has(key)
    ) {
      quotedSegments.set(key, segment);
    }
  }
  const relevantSentences = [...quotedSegments.values()];

  // Nonempty output that quotes nothing from the context (a refusal, an apology, an
  // out-of-format explanation) is a malformed grading attempt, not a low-relevance verdict.
  // Tag it as a grader error so inverse assertions cannot turn it into a spurious pass.
  const graderError = segments.length > 0 && relevantSentences.length === 0;

  if (graderError) {
    return {
      pass: false,
      score: 0,
      reason: 'Grader output does not quote the provided context',
      tokensUsed: normalizeMatcherTokenUsage(resp.tokenUsage),
      metadata: {
        graderError: true,
        graderOutputs: {
          final: resp.output,
        },
      },
    };
  }

  // Cap at the total so the score never exceeds 1.
  const numerator = Math.min(relevantSentences.length, totalContextUnits);

  // RAGAS CONTEXT RELEVANCE FORMULA: relevant units / total context units
  const score = totalContextUnits > 0 ? numerator / totalContextUnits : 0;
  const pass = score >= threshold - Number.EPSILON;

  const metadata = {
    graderOutputs: {
      final: resp.output,
    },
    extractedSentences: relevantSentences,
    totalContextUnits,
    totalContextSentences: totalContextUnits, // Backward compatibility
    contextUnits,
    relevantSentenceCount: numerator,
    insufficientInformation,
    score,
  };

  return {
    pass,
    score,
    reason: pass
      ? `Context relevance ${score.toFixed(2)} is >= ${threshold}`
      : `Context relevance ${score.toFixed(2)} is < ${threshold}`,
    tokensUsed: normalizeMatcherTokenUsage(resp.tokenUsage),
    metadata,
  };
}

type FaithfulnessVerdict = 'yes' | 'no' | 'unknown';

interface ParsedFaithfulnessVerdict {
  ordinal?: number;
  verdict: FaithfulnessVerdict;
}

const faithfulnessEntryPrefix =
  /^(?:(?:(?:(?:statement|verdict)\s+)?\d+\s*[-\u2013\u2014.):\]]|verdict\s*:)\s*)+/;

function parseFaithfulnessVerdict(
  value: string,
  requireExplicitEntry = false,
): FaithfulnessVerdict | undefined {
  const trimmed = value.trim();
  const hasBulletPrefix = /^(?:[-+*\u2013\u2014\u2022]\s+)/u.test(trimmed);
  let normalized = trimmed.replace(/^[^\p{L}\p{N}]*/u, '');
  const hasEntryPrefix = hasBulletPrefix || faithfulnessEntryPrefix.test(normalized);
  normalized = normalized.replace(faithfulnessEntryPrefix, '').replace(/^[^\p{L}]*/u, '');

  const verdict = /^(yes|no)(?![\p{L}\p{N}])/u.exec(normalized)?.[1] as 'yes' | 'no' | undefined;
  if (verdict && !requireExplicitEntry) {
    return verdict;
  }
  const suffix = verdict ? normalized.slice(verdict.length).trim() : '';
  if (
    verdict &&
    (hasEntryPrefix || /^(?:$|[^\p{L}\p{N}]+$|because\b|[:(\[\-\u2013\u2014])/u.test(suffix))
  ) {
    return verdict;
  }
  const unwrapped = normalized.match(/^.*\p{L}/su)?.[0] ?? '';
  const unknownMatch =
    /^(?:maybe|perhaps|unknown|unclear|undetermined|n\/a|not sure)(?![\p{L}\p{N}])/u.exec(
      unwrapped,
    );
  const unknownSuffix = unknownMatch ? unwrapped.slice(unknownMatch[0].length).trim() : '';
  const isKnownUnknown = Boolean(
    unknownMatch && /^(?:$|because\b|[,:(\[\-\u2013\u2014])/u.test(unknownSuffix),
  );
  if (requireExplicitEntry) {
    return hasEntryPrefix || isKnownUnknown ? 'unknown' : undefined;
  }

  // A labelled or compact value is still an ordered slot, even when it is unknown.
  const isCompactUnknown =
    !/^.$/u.test(unwrapped) && /^(?=.*\p{L})[\p{L}\p{N}]+(?:[/_-][\p{L}\p{N}]+)*$/u.test(unwrapped);
  return hasEntryPrefix || isKnownUnknown || isCompactUnknown ? 'unknown' : undefined;
}

function getFaithfulnessOrdinal(value: string): number | undefined {
  const trimmed = value.trim();
  if (/^[^\p{L}\p{N}]*[+\-\u2212]\d+\s*[-\u2013\u2014.):\]]/u.test(trimmed)) {
    return Number.NaN;
  }
  const normalized = trimmed.replace(/^[^\p{L}\p{N}]*/u, '');
  const ordinal = /^(?:(?:statement|verdict)\s+)?(\d+)\s*[-\u2013\u2014.):\]]/u.exec(
    normalized,
  )?.[1];
  return ordinal ? Number(ordinal) : undefined;
}

function hasFaithfulnessVerdictExplanation(value: string): boolean {
  let normalized = value.trim().replace(/^[^\p{L}\p{N}]*/u, '');
  normalized = normalized.replace(faithfulnessEntryPrefix, '').replace(/^[^\p{L}]*/u, '');
  const verdict = /^(yes|no)(?![\p{L}\p{N}])/u.exec(normalized)?.[1];
  return Boolean(verdict && /\p{L}/u.test(normalized.slice(verdict.length)));
}

function* getFaithfulnessVerdictChunks(value: string): Generator<string> {
  const entryStarts = [
    'yes',
    'no',
    'maybe',
    'perhaps',
    'unknown',
    'unclear',
    'undetermined',
    'n/a',
    'not sure',
  ];
  let chunkStart = 0;
  let hasVerdictExplanation: boolean | undefined;
  for (let index = 0; index < value.length; index++) {
    const character = value[index];
    if (character !== '.' && character !== '\r' && character !== '\n') {
      continue;
    }
    if (character === '.') {
      const previous = value[index - 1] ?? '';
      const next = value[index + 1] ?? '';
      if (/[\p{L}\p{N}]/u.test(previous) && /[\p{L}\p{N}]/u.test(next)) {
        let tokenStart = index - 1;
        while (tokenStart > chunkStart && /[\p{L}\p{N}]/u.test(value[tokenStart - 1])) {
          tokenStart--;
        }
        const leftToken = value.slice(tokenStart, index);
        const startsEntry = entryStarts.some(
          (entry) =>
            value.startsWith(entry, index + 1) &&
            !/[\p{L}\p{N}]/u.test(value[index + entry.length + 1] ?? ''),
        );
        const followsVerdict = leftToken === 'yes' || leftToken === 'no';
        if (!followsVerdict && !startsEntry) {
          continue;
        }
        hasVerdictExplanation ??= hasFaithfulnessVerdictExplanation(value.slice(chunkStart, index));
        if (hasVerdictExplanation) {
          continue;
        }
      }
    }
    if (index > chunkStart) {
      yield value.slice(chunkStart, index);
    }
    chunkStart = index + 1;
    hasVerdictExplanation = undefined;
  }
  if (chunkStart < value.length) {
    yield value.slice(chunkStart);
  }
}

function parseCommaSeparatedFaithfulnessVerdicts(
  chunk: string,
  expectedCount: number,
): { entries: ParsedFaithfulnessVerdict[]; hasConjunction: boolean } | null | undefined {
  if (!chunk.includes(',') && !chunk.includes(' and ') && !chunk.trimStart().startsWith('and ')) {
    return undefined;
  }

  const parsedVerdicts: ParsedFaithfulnessVerdict[] = [];
  let hasConjunction = false;
  for (const match of chunk.matchAll(/[^,]+/g)) {
    const value = match[0].trim();
    const values = value.startsWith('and ') ? [value.slice(4)] : [value];
    hasConjunction ||= values[0] !== value;
    if (values[0] === value && !parseFaithfulnessVerdict(value, true)) {
      const conjunctionIndex = value.lastIndexOf(' and ');
      if (conjunctionIndex >= 0) {
        values.splice(0, 1, value.slice(0, conjunctionIndex), value.slice(conjunctionIndex + 5));
        hasConjunction = true;
      }
    }
    for (const entry of values) {
      const verdict = parseFaithfulnessVerdict(entry, true);
      if (!verdict) {
        return hasConjunction ? null : undefined;
      }
      parsedVerdicts.push({ ordinal: getFaithfulnessOrdinal(entry), verdict });
      if (parsedVerdicts.length > expectedCount) {
        return null;
      }
    }
  }
  return parsedVerdicts.length > 1 || hasConjunction
    ? { entries: parsedVerdicts, hasConjunction }
    : undefined;
}

function parseFinalFaithfulnessVerdicts(
  output: string,
  marker: string,
  expectedCount: number,
): FaithfulnessVerdict[] | undefined {
  const markerIndex = output.indexOf(marker);
  if (markerIndex < 0 || output.indexOf(marker, markerIndex + marker.length) >= 0) {
    return undefined;
  }

  const finalVerdicts = output
    .slice(markerIndex + marker.length)
    .replace(
      /\s((?:(?:statement|verdict)\s+)?\d+\s*[-\u2013\u2014.):\]]\s*)(?=[^\p{L}\p{N}]*(?:yes|no|maybe|perhaps|unknown|unclear|undetermined|n\/a|not sure)(?![\p{L}\p{N}]))/gu,
      '\n$1',
    );
  const parsedVerdicts: FaithfulnessVerdict[] = [];
  const seenOrdinals = new Set<number>();
  let pendingOrdinal: string | undefined;
  let requireCompleteList = false;
  const addOrdinal = (explicitOrdinal: number | undefined): boolean => {
    if (explicitOrdinal === undefined) {
      return true;
    }
    if (
      !Number.isSafeInteger(explicitOrdinal) ||
      explicitOrdinal < 1 ||
      explicitOrdinal > expectedCount ||
      seenOrdinals.has(explicitOrdinal)
    ) {
      return false;
    }
    seenOrdinals.add(explicitOrdinal);
    return true;
  };

  // Keep ordered slots and only accept a comma list when every item looks like an entry.
  // Duplicate markers or ordinals and excess entries are ambiguous, so fail closed.
  for (const value of getFaithfulnessVerdictChunks(finalVerdicts)) {
    const ordinal = /^\s*((?:(?:statement|verdict)\s+)?\d+)\s*$/.exec(value)?.[1];
    if (ordinal) {
      pendingOrdinal = ordinal;
      continue;
    }

    const chunk = pendingOrdinal ? `${pendingOrdinal}) ${value}` : value;
    pendingOrdinal = undefined;
    const commaVerdicts = parseCommaSeparatedFaithfulnessVerdicts(chunk, expectedCount);
    if (commaVerdicts === null) {
      return undefined;
    }
    if (commaVerdicts) {
      requireCompleteList ||= commaVerdicts.hasConjunction;
      for (const { ordinal: explicitOrdinal, verdict } of commaVerdicts.entries) {
        if (!addOrdinal(explicitOrdinal)) {
          return undefined;
        }
        parsedVerdicts.push(verdict);
      }
    } else {
      if (!addOrdinal(getFaithfulnessOrdinal(chunk))) {
        return undefined;
      }
      const verdict = parseFaithfulnessVerdict(chunk);
      if (verdict) {
        parsedVerdicts.push(verdict);
      } else if (/\p{L}/u.test(chunk)) {
        // Unparsed text could be a malformed verdict if any slots are missing.
        requireCompleteList = true;
      }
    }
    if (parsedVerdicts.length > expectedCount) {
      return undefined;
    }
  }
  return requireCompleteList && parsedVerdicts.length !== expectedCount
    ? undefined
    : parsedVerdicts;
}

export async function matchesContextFaithfulness(
  query: string,
  output: string,
  context: string | string[],
  threshold: number,
  grading?: GradingConfig,
  vars?: Record<string, VarValue>,
  providerCallContext?: CallApiContextParams,
): Promise<Omit<GradingResult, 'assertion'>> {
  const textProvider = await getAndCheckProvider(
    'text',
    grading?.provider,
    (await getDefaultProviders()).gradingProvider,
    'faithfulness check',
  );

  const tokensUsed = normalizeMatcherTokenUsage(undefined);

  if (grading?.rubricPrompt) {
    invariant(Array.isArray(grading.rubricPrompt), 'rubricPrompt must be an array');
  }
  // Load rubric prompts using loadRubricPrompt to support file:// references with templates
  const rawLongformPrompt =
    typeof grading?.rubricPrompt?.[0] === 'string'
      ? grading?.rubricPrompt?.[0]
      : grading?.rubricPrompt?.[0]?.content;
  const rawNliPrompt =
    typeof grading?.rubricPrompt?.[1] === 'string'
      ? grading?.rubricPrompt?.[1]
      : grading?.rubricPrompt?.[1]?.content;
  const longformPrompt = await loadRubricPrompt(rawLongformPrompt, CONTEXT_FAITHFULNESS_LONGFORM);
  const nliPrompt = await loadRubricPrompt(rawNliPrompt, CONTEXT_FAITHFULNESS_NLI_STATEMENTS);

  let promptText = await renderLlmRubricPrompt(longformPrompt, {
    ...(vars || {}),
    question: query,
    answer: tryParse(output),
  });

  let resp = await callProviderWithContext(
    textProvider,
    promptText,
    'context-faithfulness-longform',
    {
      ...(vars || {}),
      question: query,
      answer: tryParse(output),
    },
    providerCallContext,
  );
  accumulateTokenUsage(tokensUsed, resp.tokenUsage);
  if (resp.error || !resp.output) {
    return graderFail(resp.error || 'No output', tokensUsed);
  }

  invariant(typeof resp.output === 'string', 'context-faithfulness produced malformed response');

  const contextString = serializeContext(context);

  const statements = splitIntoSentences(resp.output);
  if (statements.length === 0) {
    return graderFail('Could not extract context-faithfulness statements', tokensUsed);
  }
  promptText = await renderLlmRubricPrompt(nliPrompt, {
    ...(vars || {}),
    context: contextString,
    statements,
  });

  resp = await callProviderWithContext(
    textProvider,
    promptText,
    'context-faithfulness-nli',
    {
      ...(vars || {}),
      context: contextString,
      statements,
    },
    providerCallContext,
  );
  accumulateTokenUsage(tokensUsed, resp.tokenUsage);
  if (resp.error || !resp.output) {
    return graderFail(resp.error || 'No output', tokensUsed);
  }

  invariant(typeof resp.output === 'string', 'context-faithfulness produced malformed response');

  const finalAnswer = 'final verdict for each statement in order:';
  const verdicts = resp.output
    .toLowerCase()
    .trim()
    .replace(/final verdict for each statement in order\s*:/gu, finalAnswer);
  let score = 0;
  let parsedVerdict = false;
  if (verdicts.includes(finalAnswer)) {
    const parsedVerdicts = parseFinalFaithfulnessVerdicts(verdicts, finalAnswer, statements.length);
    // A response that yields no recognizable yes/no verdict is a failed grading attempt,
    // not a genuine 0.00 faithfulness verdict, so let it fall through to graderFail below.
    if (parsedVerdicts?.some((verdict) => verdict !== 'unknown')) {
      parsedVerdict = true;
      // Missing verdicts stay unsupported: yes / statements.length is equivalent to
      // 1 - (unsupported + missing) / statements.length.
      score = parsedVerdicts.filter((verdict) => verdict === 'yes').length / statements.length;
    }
  } else {
    const noVerdictCount = verdicts.split('verdict: no').length - 1;
    const yesVerdictCount = verdicts.split('verdict: yes').length - 1;
    if (noVerdictCount + yesVerdictCount > 0) {
      parsedVerdict = true;
      const missingVerdicts = Math.max(0, statements.length - noVerdictCount - yesVerdictCount);
      score = 1 - (noVerdictCount + missingVerdicts) / statements.length;
    }
  }
  if (!parsedVerdict) {
    return graderFail('Could not parse context-faithfulness verdicts', tokensUsed);
  }
  score = Math.min(1, Math.max(0, score));
  const pass = score >= threshold - Number.EPSILON;
  return {
    pass,
    score,
    reason: pass
      ? `Faithfulness ${score.toFixed(2)} is >= ${threshold}`
      : `Faithfulness ${score.toFixed(2)} is < ${threshold}`,
    tokensUsed,
  };
}
