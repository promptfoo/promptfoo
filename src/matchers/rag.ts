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

  const embed = (text: string) =>
    callGradingProvider(
      embeddingProvider,
      'answer-relevance.embedding',
      (context) => callEmbeddingProvider(embeddingProvider, text, context),
      { callContext: providerCallContext, operationName: 'embeddings' },
    );
  const inputEmbeddingResp = await embed(input);
  accumulateTokenUsage(tokensUsed, inputEmbeddingResp.tokenUsage);
  if (inputEmbeddingResp.error || !isValidEmbedding(inputEmbeddingResp.embedding)) {
    return graderFail(inputEmbeddingResp.error || 'Invalid input embedding', tokensUsed);
  }
  const inputEmbedding = inputEmbeddingResp.embedding;

  const questionsWithScores: { question: string; similarity: number }[] = [];
  for (const question of candidateQuestions) {
    const resp = await embed(question);
    accumulateTokenUsage(tokensUsed, resp.tokenUsage);
    if (resp.error || !isValidEmbedding(resp.embedding, inputEmbedding.length)) {
      return graderFail(resp.error || 'Invalid question embedding', tokensUsed);
    }
    const questionSimilarity = cosineSimilarity(inputEmbedding, resp.embedding);
    if (!Number.isFinite(questionSimilarity)) {
      return graderFail('Invalid embedding similarity', tokensUsed);
    }
    questionsWithScores.push({ question, similarity: questionSimilarity });
  }

  const similarity =
    questionsWithScores.reduce((sum, item) => sum + item.similarity, 0) /
    questionsWithScores.length;
  const pass = similarity >= threshold - Number.EPSILON;
  const greaterThanReason = `Relevance ${similarity.toFixed(
    2,
  )} is greater than threshold ${threshold}`;
  const lessThanReason = `Relevance ${similarity.toFixed(2)} is less than threshold ${threshold}`;

  return {
    pass,
    score: similarity,
    reason: pass ? greaterThanReason : lessThanReason,
    tokensUsed,
    metadata: {
      generatedQuestions: questionsWithScores,
      averageSimilarity: similarity,
      threshold,
    },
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

  const attributedTokenLower = CONTEXT_RECALL_ATTRIBUTED_TOKEN.toLowerCase();
  const notAttributedTokenLower = CONTEXT_RECALL_NOT_ATTRIBUTED_TOKEN.toLowerCase();
  const sentenceAttributions: { sentence: string; attributed: boolean }[] = [];
  let attributedSentences = 0;

  for (const sentence of splitIntoSentences(resp.output)) {
    // Ignore unmarked preambles (#1506). A negative marker wins if both are present.
    const lowerSentence = sentence.toLowerCase();
    const hasNegativeMarker = lowerSentence.includes(notAttributedTokenLower);
    if (!hasNegativeMarker && !lowerSentence.includes(attributedTokenLower)) {
      continue;
    }
    if (!hasNegativeMarker) {
      attributedSentences++;
    }
    // Extract the actual sentence content without the classification part
    const sentenceMatch = sentence.match(/^\d+\.\s*([^\.]+\.)/);
    const cleanSentence = sentenceMatch ? sentenceMatch[1].trim() : sentence.split('.')[0].trim();
    sentenceAttributions.push({ sentence: cleanSentence, attributed: !hasNegativeMarker });
  }

  // A refusal or malformed response must fail even at threshold zero or under negation.
  const totalSentences = sentenceAttributions.length;
  const graderError = totalSentences === 0;
  const score = graderError ? 0 : attributedSentences / totalSentences;
  const pass = !graderError && score >= threshold - Number.EPSILON;

  return {
    pass,
    score,
    reason: graderError
      ? 'Grader returned no [Attributed]/[Not Attributed] classifications'
      : `Recall ${score.toFixed(2)} is ${pass ? '>=' : '<'} ${threshold}`,
    tokensUsed: normalizeMatcherTokenUsage(resp.tokenUsage),
    metadata: {
      sentenceAttributions,
      totalSentences,
      attributedSentences,
      score,
      ...(graderError && { graderError }),
    },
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

function continuesExplanation(explanation: string, line: string, entry: string): boolean {
  if (!explanation || /^verdict:/i.test(entry)) {
    return false;
  }
  // A code span can quote an answer in wrapped prose, even before a dash.
  if (line.startsWith('`')) {
    return true;
  }
  if (/^(?:\d+\)|[-*+]\s+(?!\d)|(?:yes|no)\s*(?:[:(–—]|-\s))/i.test(entry)) {
    return false;
  }
  // Bare votes must stand on their own without quotation or emphasis.
  return !(/^[:(–—-]/.test(explanation) && /^(?:Yes|No|YES|NO)$/.test(line));
}

// A final answer can be a numbered list, Markdown bullets or plain votes. Only
// the leading vote counts. Explanations can wrap and can mention the opposite vote.
function scoreFinalVerdicts(answer: string, statements: number): number | undefined {
  // Unwrap complete labels and move periods outside marked votes before splitting.
  let text = answer
    .replace(/^[*_]+(?=\s|$)/, '')
    .replace(/(\*{1,3}|_{1,3})(verdict:[ \t]*\w+\.?)\1/gi, '$2')
    .replace(/([*_`]{1,3})(yes|no)\.\1/gi, '$1$2$1.')
    .trim();
  const numbered = /^(?:\(\d+\)|\d+[.)])/.test(text);
  if (numbered) {
    // Protect list ordinals before splitting sentences, leaving decimal points intact.
    text = text.startsWith('(')
      ? text.replace(/(^|\n|\.[ \t])([ \t]*)\((\d+)\)/g, '$1$2$3)')
      : text.replace(/(^|\n|\.[ \t])([ \t]*\d+)\.(?!\d)/g, '$1$2)');
  }

  let count = 0;
  let supported = 0;
  for (const sentence of text.split(/\.(?!\d)/)) {
    let explanation = '';
    for (const rawLine of sentence.split('\n')) {
      const line = rawLine.trim();
      const entry = line.replace(/(\*{1,3}|_{1,3}|`{1,3})(verdict:|yes|no)\1/gi, '$2');
      if (!line || continuesExplanation(explanation, line, entry)) {
        continue;
      }

      const vote = /^(?:(\d+)\)|[-*+]\s+)?\s*(?:verdict:\s*)?(yes|no)\b(.*)$/i.exec(entry);
      if (!vote || (numbered ? Number(vote[1]) !== count + 1 : vote[1])) {
        return undefined;
      }
      const rest = vote[3].trim();
      if (/^(?:-\S|[/?]|,?\s*(?:&|or|and)\s*(?:yes|no)\b|,\s*(?:yes|no)$)/i.test(rest)) {
        return undefined;
      }
      explanation = rest;
      count++;
      if (vote[2].toLowerCase() === 'yes') {
        supported++;
      }
    }
  }
  return count > 0 && count <= statements ? supported / statements : undefined;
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

  const header = /final verdict for each statement in order:/i.exec(resp.output);
  let score: number | undefined;
  if (header) {
    const answer = resp.output.slice(header.index + header[0].length);
    score = scoreFinalVerdicts(answer, statements.length);
  } else {
    const verdicts = resp.output.toLowerCase();
    const no = verdicts.split('verdict: no').length - 1;
    const yes = verdicts.split('verdict: yes').length - 1;
    if (no + yes > 0) {
      score = Math.max(0, Math.min(yes, statements.length - no)) / statements.length;
    }
  }
  if (score === undefined) {
    return graderFail('Could not parse context-faithfulness verdicts', tokensUsed);
  }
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
