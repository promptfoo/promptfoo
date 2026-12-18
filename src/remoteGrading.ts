import { fetchWithCache } from './cache';
import logger from './logger';
import { prepareRemoteGradingPayload } from './node/remoteGrading';
import { getRequestTimeoutMs } from './providers/shared';
import { getRemoteGenerationHeaders, getRemoteGenerationUrl } from './redteam/remoteGeneration';
import { getActiveTraceparent } from './tracing/spanRoles';
import {
  enforceTaxonomyVerdict,
  type GradingResult,
  hasMatchingTaxonomy,
  type StructuredGradingRubric,
} from './types/grading';

type RemoteGradingPayload = Partial<StructuredGradingRubric> & {
  task: string;
  [key: string]: unknown;
};

function redactImagePayloads(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactImagePayloads(item));
  }

  if (!value || typeof value !== 'object') {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      if (key === 'images' && Array.isArray(item)) {
        return [
          key,
          item.map((image) => {
            if (!image || typeof image !== 'object' || Array.isArray(image)) {
              return redactImagePayloads(image);
            }

            return Object.fromEntries(
              Object.entries(image).map(([imageKey, imageValue]) => [
                imageKey,
                imageKey === 'data' ? '[REDACTED_IMAGE_DATA]' : redactImagePayloads(imageValue),
              ]),
            );
          }),
        ];
      }

      return [key, redactImagePayloads(item)];
    }),
  );
}

export async function doRemoteGrading(
  payload: RemoteGradingPayload,
  options?: { validateFindings?: boolean },
): Promise<Omit<GradingResult, 'assertion'>> {
  try {
    const url = getRemoteGenerationUrl();
    const { taxonomy } = payload;
    const { wirePayload, supported } = await prepareRemoteGradingPayload(url, payload);
    const body = JSON.stringify(wirePayload);
    const traceparent = getActiveTraceparent();
    logger.debug('Performing remote grading', { body: redactImagePayloads(wirePayload) });
    const { cached, data, status, statusText } = await fetchWithCache(
      url,
      {
        method: 'POST',
        headers: getRemoteGenerationHeaders(traceparent ? { traceparent } : undefined),
        body,
      },
      getRequestTimeoutMs(),
    );

    logger.debug(
      `Remote grading result: status=${status}, statusText=${statusText}, data=${JSON.stringify(data)}`,
    );

    if (status !== 200) {
      throw new Error(
        `Remote grading failed with status ${status}: ${statusText} ${JSON.stringify(data)}`,
      );
    }
    const { result } = data as { result: GradingResult };

    if (!result || result.pass === undefined) {
      throw new Error(`Remote grading failed. Response data is invalid: ${JSON.stringify(data)}`);
    }

    const metadata = { ...result.metadata };
    const expectedTaxonomy =
      supported && options?.validateFindings !== false ? taxonomy : undefined;
    const verifiedFindings =
      expectedTaxonomy &&
      typeof payload.output === 'string' &&
      hasMatchingTaxonomy(result, expectedTaxonomy, payload.output);
    if (!verifiedFindings) {
      delete metadata.taxonomy;
    }
    const grade = {
      pass: result.pass,
      score: result.score,
      reason: result.reason,
      ...(verifiedFindings && { findings: result.findings }),
      tokensUsed: cached
        ? {
            total: 0,
            cached:
              result.tokensUsed?.total ??
              (result.tokensUsed?.prompt ?? 0) + (result.tokensUsed?.completion ?? 0),
            numRequests: 0,
          }
        : result.tokensUsed
          ? {
              ...result.tokensUsed,
              // This endpoint represents one grading task even when the task uses multiple models.
              numRequests: 1,
            }
          : undefined,
      metadata: cached ? { ...metadata, cachedResponse: true } : result.metadata && metadata,
    };
    // The remote matcher omits findings when the evidence is in the image.
    // Still validate any findings it does return against the caption.
    if (
      Array.isArray(payload.images) &&
      payload.images.length &&
      result.findings === undefined &&
      result.metadata?.taxonomy === undefined
    ) {
      return grade;
    }
    return enforceTaxonomyVerdict(grade, expectedTaxonomy);
  } catch (error) {
    throw new Error(`Could not perform remote grading: ${error}`);
  }
}
