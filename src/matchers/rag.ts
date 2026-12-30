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
  if (inputEmbeddingResp.error || !inputEmbeddingResp.embedding) {
    return graderFail(inputEmbeddingResp.error || 'No embedding', tokensUsed);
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
    if (resp.error || !resp.embedding) {
      return graderFail(resp.error || 'No embedding', tokensUsed);
    }
    const questionSimilarity = cosineSimilarity(inputEmbedding, resp.embedding);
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
  const verdicts = resp.output.toLowerCase();
  let score = 0;
  let parsedVerdict = false;
  const start = verdicts.indexOf(finalAnswer);
  if (start >= 0) {
    const answer = verdicts
      .slice(start + finalAnswer.length)
      .replace(/^[*_]+/, '')
      .replace(/(\*{1,3}|_{1,3})(verdict:|(?:yes|no)\.?)\1/g, '$2')
      // Keep the ordinal with its verdict, without splitting decimal values.
      .replace(/(^|\n|\.[ \t])([ \t]*\d+)\.(?!\d)/g, '$1$2)');
    const entries = /^\s*\(\d+\)/.test(answer)
      ? answer.replace(/(^|\n|\.[ \t])([ \t]*)\((\d+)\)/g, '$1$2$3)')
      : answer;
    const numbered = /^\s*\d+\)/.test(entries);
    const parsedVerdicts = entries
      // Separate a dash or colon explanation from a following bare vote.
      .replace(
        /^[ \t]*(?:yes|no)[ \t]*[:–—-].*(?=\r?\n[ \t]*(?:yes|no)(?:\.(?!\d)|[ \t]*$))/gm,
        '$&.',
      )
      // Find item boundaries before unwrapping quoted words in explanations.
      .replace(
        /\n(?=[ \t]*(?:\d+\)|[-*+][ \t](?![ \t]*\d)|verdict:|(?:yes|no)[ \t]*(?:[:(–—]|-[ \t])))/g,
        '.\n',
      )
      .replace(/(`{1,3})(verdict:|(?:yes|no)\.?)\1/g, '$2')
      // Start a fresh line at each sentence so mixed lists can end in a bare vote.
      .replace(/\.(?!\d)/g, '.\n')
      .replace(
        /^[ \t]*((?:(?:\d+\)|[-*+])[ \t]*)?(?:verdict:[ \t]*)?(?:yes|no)(?:[ \t]*\([^\n]*\))?)[ \t]*\r?$/gm,
        '$1.',
      )
      .split(/\.(?!\d)/)
      .filter((part) => part.trim())
      .map((part, index) => {
        const match = /^(?:(\d+)\)|[-*+])?\s*[*_]*(?:verdict:\s*)?(yes|no)\b(?!-\S)/.exec(
          part.trimStart(),
        );
        if (!match || (numbered ? Number(match[1]) !== index + 1 : match[1])) {
          return undefined;
        }
        return match[2];
      });
    if (
      parsedVerdicts.length > 0 &&
      parsedVerdicts.length <= statements.length &&
      parsedVerdicts.every(Boolean)
    ) {
      parsedVerdict = true;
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
