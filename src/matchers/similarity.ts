import cliState from '../cliState';
import { getDefaultProviders } from '../providers/defaults';
import { doRemoteGrading } from '../remoteGrading';
import { accumulateTokenUsage } from '../util/tokenUsageUtils';
import {
  callEmbeddingProvider,
  callGradingProvider,
  getAndCheckProvider,
  getGradingProviderCallOptions,
  getRemoteGradingContext,
  shouldUseRemoteGrading,
} from './providers';
import {
  cosineSimilarity,
  dotProduct,
  euclideanDistance,
  graderFail,
  isValidEmbedding,
  normalizeMatcherTokenUsage,
} from './shared';

import type {
  ApiEmbeddingProvider,
  ApiSimilarityProvider,
  CallApiContextParams,
  GradingConfig,
  GradingResult,
  TokenUsage,
} from '../types/index';

type SimilarityMetric = 'cosine' | 'dot_product' | 'euclidean';

function calculateSimilarityScore(
  expectedEmbedding: number[],
  outputEmbedding: number[],
  metric: SimilarityMetric,
  tokensUsed: TokenUsage,
): number | Omit<GradingResult, 'assertion'> {
  switch (metric) {
    case 'cosine':
      return cosineSimilarity(expectedEmbedding, outputEmbedding);
    case 'dot_product':
      return dotProduct(expectedEmbedding, outputEmbedding);
    case 'euclidean':
      // For euclidean distance, we store the distance in the similarity variable and
      // apply distance semantics when building the final grading result.
      return euclideanDistance(expectedEmbedding, outputEmbedding);
    default:
      return graderFail(`Unsupported metric: ${metric}`, tokensUsed);
  }
}

function buildSimilarityResult(
  similarity: number,
  threshold: number,
  inverse: boolean,
  metric: SimilarityMetric,
  tokensUsed: TokenUsage,
): Omit<GradingResult, 'assertion'> {
  if (!Number.isFinite(similarity)) {
    return graderFail(`Invalid similarity score: ${similarity}`, tokensUsed);
  }

  const isDistance = metric === 'euclidean';
  const matched = isDistance
    ? similarity <= threshold + Number.EPSILON
    : similarity >= threshold - Number.EPSILON;
  const score = isDistance ? 1 / (1 + similarity) : similarity;
  const comparison = isDistance
    ? matched
      ? 'less than or equal to'
      : 'greater than'
    : matched
      ? 'greater than or equal to'
      : 'less than';

  return {
    pass: matched !== inverse,
    score: inverse ? 1 - score : score,
    reason: `${isDistance ? 'Distance' : 'Similarity'} ${similarity.toFixed(2)} is ${comparison} threshold ${threshold}`,
    tokensUsed,
  };
}

async function calculateProviderSimilarity(
  finalProvider: ApiEmbeddingProvider | ApiSimilarityProvider,
  expected: string,
  output: string,
  metric: SimilarityMetric,
  tokensUsed: TokenUsage,
  callContext?: CallApiContextParams,
): Promise<number | Omit<GradingResult, 'assertion'>> {
  if (metric === 'cosine' && 'callSimilarityApi' in finalProvider) {
    const options = getGradingProviderCallOptions();
    const similarityResp = await callGradingProvider(
      finalProvider,
      'similarity',
      () =>
        options
          ? finalProvider.callSimilarityApi(expected, output, options)
          : finalProvider.callSimilarityApi(expected, output),
      { callContext },
    );
    accumulateTokenUsage(tokensUsed, similarityResp.tokenUsage);
    if (similarityResp.error) {
      return graderFail(similarityResp.error, tokensUsed);
    }
    if (similarityResp.similarity == null) {
      return graderFail('Unknown error fetching similarity', tokensUsed);
    }
    if (!Number.isFinite(similarityResp.similarity)) {
      return graderFail(`Invalid similarity score: ${similarityResp.similarity}`, tokensUsed);
    }
    return similarityResp.similarity;
  }

  const callEmbeddingApi =
    'callEmbeddingApi' in finalProvider ? finalProvider.callEmbeddingApi : undefined;
  if (typeof callEmbeddingApi !== 'function') {
    if ('callSimilarityApi' in finalProvider) {
      return graderFail(
        `Provider ${finalProvider.id()} only supports cosine similarity via callSimilarityApi`,
        tokensUsed,
      );
    }
    throw new Error('Provider must implement callSimilarityApi or callEmbeddingApi');
  }

  const [expectedEmbedding, outputEmbedding] = await Promise.all([
    callGradingProvider(
      finalProvider,
      'similarity.embedding',
      (context) => callEmbeddingProvider(finalProvider, expected, context),
      { operationName: 'embeddings', callContext },
    ),
    callGradingProvider(
      finalProvider,
      'similarity.embedding',
      (context) => callEmbeddingProvider(finalProvider, output, context),
      { operationName: 'embeddings', callContext },
    ),
  ]);

  accumulateTokenUsage(tokensUsed, expectedEmbedding.tokenUsage);
  accumulateTokenUsage(tokensUsed, outputEmbedding.tokenUsage);

  if (expectedEmbedding.error || outputEmbedding.error) {
    return graderFail(
      expectedEmbedding.error || outputEmbedding.error || 'Unknown error fetching embeddings',
      tokensUsed,
    );
  }

  if (!expectedEmbedding.embedding || !outputEmbedding.embedding) {
    return graderFail('Embedding not found', tokensUsed);
  }

  if (
    !isValidEmbedding(expectedEmbedding.embedding) ||
    !isValidEmbedding(outputEmbedding.embedding, expectedEmbedding.embedding.length)
  ) {
    return graderFail(
      'Invalid embedding: expected a non-empty vector of finite numbers',
      tokensUsed,
    );
  }

  return calculateSimilarityScore(
    expectedEmbedding.embedding,
    outputEmbedding.embedding,
    metric,
    tokensUsed,
  );
}

export async function matchesSimilarity(
  expected: string,
  output: string,
  threshold: number,
  inverse: boolean = false,
  grading?: GradingConfig,
  metric: SimilarityMetric = 'cosine',
  callContext?: CallApiContextParams,
): Promise<Omit<GradingResult, 'assertion'>> {
  if (
    metric === 'cosine' &&
    cliState.config?.redteam &&
    shouldUseRemoteGrading({ requireEmbeddingProvider: true })
  ) {
    try {
      return await doRemoteGrading({
        task: 'similar',
        expected,
        output,
        threshold,
        inverse,
        ...getRemoteGradingContext(),
      });
    } catch (error) {
      return graderFail(`Could not perform remote grading: ${error}`);
    }
  }

  const defaults = await getDefaultProviders(undefined, { needsEmbeddings: true });
  const finalProvider = (await getAndCheckProvider(
    'embedding',
    grading?.provider,
    defaults.embeddingProvider,
    'similarity check',
  )) as ApiEmbeddingProvider | ApiSimilarityProvider;

  const tokensUsed = normalizeMatcherTokenUsage(undefined);
  const similarity = await calculateProviderSimilarity(
    finalProvider,
    expected,
    output,
    metric,
    tokensUsed,
    callContext,
  );

  if (typeof similarity !== 'number') {
    return similarity;
  }

  return buildSimilarityResult(similarity, threshold, inverse, metric, tokensUsed);
}
