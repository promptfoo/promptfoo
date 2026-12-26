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

const LIST_MARKER_PREFIX = /^(?:[-*•–—]|\(?(?:\d+|[a-z])[.)]) /;
const GRADER_PREAMBLE =
  /^\s*(?:candidate sentences:|here (?:is the relevant sentence|are the relevant sentences)\.(?=\s|$))[ \t]*(?:\r?\n)?/i;

function normalizeForComparison(value: string): string {
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

// Match the whole label, even inside a chunk. "1. Alpha" is not "11. Alpha".
function containsSourceLabel(unit: string, text: string): boolean {
  for (let i = unit.indexOf(text); i !== -1; i = unit.indexOf(text, i + 1)) {
    // Skip matching Markdown delimiters while preserving identifiers like ref_A.
    let start = i;
    let end = i + text.length;
    while (start > 0 && /[*_`~]/.test(unit[start - 1]) && unit[start - 1] === unit[end]) {
      start--;
      end++;
    }
    if (start === 0 || /[ 。！？\p{Ps}]/u.test(unit[start - 1])) {
      return true;
    }
    // A quote can open a labeled passage. An apostrophe in "John's." cannot.
    if (
      /\p{Quotation_Mark}/u.test(unit[start - 1]) &&
      !/[\p{L}\p{N}]['’]$/u.test(unit.slice(0, start))
    ) {
      return true;
    }
  }
  return false;
}

function selectContextQuotes(
  segments: string[],
  contextUnits: string[],
  contextNormalized: string,
): { segment: string; source: string }[] {
  // Only count segments whose sentences are quoted from the context. A grader line can
  // join nonadjacent sentences from a chunk, but still counts as one selected unit.
  // Dedupe on normalized text so reformatted repeats count once.
  const quotedSegments = new Map<string, { segment: string; source: string }>();
  const normalizedUnits = contextUnits.map(normalizeForComparison);
  const exactUnits = new Set(normalizedUnits);
  const labeledQuotes = new Set<string>();
  for (const segment of segments) {
    const normalized = normalizeForComparison(segment);
    const label = normalized.match(LIST_MARKER_PREFIX)?.[0] ?? '';
    const quote = normalized.slice(label.length);
    // An exact labeled fact like "A) 1991." is already grounded. Splitting
    // the body would discard "1991." as a bare list marker.
    const exact = exactUnits.has(normalized);
    const sentences = exact && label ? [quote] : splitTextIntoSentences(quote);

    // A stranded "A." can start "A. B!", but must not match the end of "Canada.".
    const markerOnly = /^[a-z]\.$/.test(quote);
    const matches = exact
      ? [normalized]
      : normalizedUnits.filter((unit) =>
          markerOnly
            ? containsSourceLabel(unit, quote)
            : sentences.every((sentence) => unit.includes(sentence)),
        );
    // A quotation can also span multiple lines, with no single matching unit.
    if (
      !matches.length &&
      (markerOnly || !sentences.every((sentence) => contextNormalized.includes(sentence)))
    ) {
      continue;
    }

    // Resolve a source label before counting. Re-splitting the original text
    // would drop numeric markers like "1." and lose the source identity.
    const labeled = label
      ? matches.filter((unit) => containsSourceLabel(unit, label + (sentences[0] ?? quote)))
      : [];
    // A marker alone is never evidence without its source label.
    if (!sentences.length && !labeled.length) {
      continue;
    }
    const key = labeled.length ? normalized : quote;
    if (labeled.length) {
      labeledQuotes.add(quote);
    }
    if (quotedSegments.has(key)) {
      continue;
    }
    // A cross-line or ambiguous extraction has no unique source unit.
    const sources = labeled.length ? labeled : matches;
    quotedSegments.set(key, { segment, source: sources.length === 1 ? sources[0] : key });
  }
  // A bare repeat of a labeled selection is not another source unit.
  for (const quote of labeledQuotes) {
    if (!exactUnits.has(quote)) {
      quotedSegments.delete(quote);
    }
  }
  return [...quotedSegments.values()];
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
  const contextNormalized = normalizeForComparison(contextString);
  // Remove a grader introduction before segmentation unless the source contains it.
  const graderOutput = resp.output.replace(GRADER_PREAMBLE, (cue) =>
    contextNormalized.includes(normalizeForComparison(cue)) ? cue : '',
  );
  const segments = insufficientInformation ? [] : segmentRelevant(graderOutput);

  const selections = selectContextQuotes(segments, contextUnits, contextNormalized);

  // Nonempty output that quotes nothing from the context (a refusal, an apology, an
  // out-of-format explanation) is a malformed grading attempt, not a low-relevance verdict.
  // Tag it as a grader error so inverse assertions cannot turn it into a spurious pass.
  const graderError =
    !insufficientInformation && resp.output.trim().length > 0 && selections.length === 0;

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

  // Keep every extraction as evidence, but count a uniquely identified source unit only once.
  const relevantSentences = selections.map(({ segment }) => segment);
  const numerator = Math.min(
    new Set(selections.map(({ source }) => source)).size,
    totalContextUnits,
  );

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

  let finalAnswer = 'Final verdict for each statement in order:';
  finalAnswer = finalAnswer.toLowerCase();
  let verdicts = resp.output.toLowerCase().trim();
  let score = 0;
  let parsedVerdict = false;
  if (verdicts.includes(finalAnswer)) {
    verdicts = verdicts.slice(verdicts.indexOf(finalAnswer) + finalAnswer.length);
    const parsedVerdicts = verdicts.split('.').filter((answer) => answer.trim() !== '');
    if (
      parsedVerdicts.length > 0 &&
      parsedVerdicts.every((answer) => /\b(?:yes|no)\b/.test(answer))
    ) {
      parsedVerdict = true;
      const unsupportedVerdicts = parsedVerdicts.filter((answer) => !answer.includes('yes')).length;
      const missingVerdicts = Math.max(0, statements.length - parsedVerdicts.length);
      score = 1 - (unsupportedVerdicts + missingVerdicts) / statements.length;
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
