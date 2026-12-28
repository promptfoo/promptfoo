import { AwsBedrockGenericProvider } from './base';
import { resolveBedrockMantleRegion } from './mantle';
import { getBedrockRuntimeBillingRegion } from './pricing';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../../types/providers';

// USD per output image. Editing and upscaling use US inference profiles.
// https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrockFoundationModels/current/index.csv
const STYLE_TRANSFER = 'us.stability.stable-style-transfer-v1:0';
const PRICES = new Map([
  ['stability.stable-image-core-v1:1', 0.04],
  ['stability.stable-image-ultra-v1:1', 0.14],
  ['stability.sd3-5-large-v1:0', 0.08],
  ['us.stability.stable-conservative-upscale-v1:0', 0.4],
  ['us.stability.stable-creative-upscale-v1:0', 0.6],
  ['us.stability.stable-fast-upscale-v1:0', 0.03],
  ['us.stability.stable-image-control-sketch-v1:0', 0.07],
  ['us.stability.stable-image-control-structure-v1:0', 0.07],
  ['us.stability.stable-image-erase-object-v1:0', 0.07],
  ['us.stability.stable-image-inpaint-v1:0', 0.07],
  ['us.stability.stable-outpaint-v1:0', 0.06],
  ['us.stability.stable-image-remove-background-v1:0', 0.07],
  ['us.stability.stable-image-search-recolor-v1:0', 0.07],
  ['us.stability.stable-image-search-replace-v1:0', 0.07],
  ['us.stability.stable-image-style-guide-v1:0', 0.07],
  [STYLE_TRANSFER, 0.08],
]);

function imageType(value: unknown) {
  if (
    typeof value !== 'string' ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  ) {
    return undefined;
  }
  const header = Buffer.from(value.slice(0, 16), 'base64');
  if (header.toString('hex', 0, 8) === '89504e470d0a1a0a') {
    return 'image/png';
  }
  if (header.toString('hex', 0, 3) === 'ffd8ff') {
    return 'image/jpeg';
  }
  if (header.toString('latin1', 0, 4) === 'RIFF' && header.toString('latin1', 8) === 'WEBP') {
    return 'image/webp';
  }
  return undefined;
}

export class BedrockStabilityProvider extends AwsBedrockGenericProvider implements ApiProvider {
  override getRegion() {
    return resolveBedrockMantleRegion(this.config, this.env, 'us-west-2');
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const signal = options?.abortSignal;
    signal?.throwIfAborted();
    const price = PRICES.get(this.modelName);
    const usProfile = this.modelName.startsWith('us.');
    const alternate = usProfile ? this.modelName.slice(3) : `us.${this.modelName}`;
    if (price === undefined && PRICES.has(alternate)) {
      return { error: `Use bedrock:${alternate} for this image service.` };
    }
    const guardrail = this.getGuardrailSettings(context?.prompt?.config);
    if (guardrail.guardrailIdentifier || guardrail.guardrailVersion) {
      return { error: 'This Stability AI image provider does not support Bedrock guardrails.' };
    }
    let params: Record<string, unknown>;
    try {
      params = prompt.trimStart().startsWith('{') ? JSON.parse(prompt) : { prompt };
    } catch {
      return { error: 'Invalid JSON object in Stability AI request.' };
    }
    for (const key of ['image', 'mask', 'init_image', 'style_image']) {
      const input = params[key];
      if (typeof input === 'string') {
        params[key] = input.replace(/^data:image\/[^,]+;base64,/i, '');
      }
    }

    if (usProfile && price !== undefined) {
      const required =
        this.modelName === STYLE_TRANSFER ? ['init_image', 'style_image'] : ['image'];
      if (required.some((key) => typeof params[key] !== 'string' || !params[key].trim())) {
        return {
          error: `${this.modelName} requires a JSON request with ${required.join(' and ')}.`,
        };
      }
    }

    const bedrock = await this.getBedrockInstance();
    signal?.throwIfAborted();
    let response;
    try {
      response = await bedrock.invokeModel(
        {
          modelId: this.modelName,
          contentType: 'application/json',
          accept: 'application/json',
          body: JSON.stringify(params),
        },
        { abortSignal: signal },
      );
    } catch (err) {
      signal?.throwIfAborted();
      // Validation errors can contain the input image. Only surface the HTTP status.
      const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata
        ?.httpStatusCode;
      return {
        error: `Bedrock Stability AI invocation failed${Number.isInteger(status) ? ` (HTTP ${status})` : ''}. Check model access, region and request parameters.`,
      };
    }
    signal?.throwIfAborted();
    let result;
    try {
      result = JSON.parse(response.body.transformToString());
    } catch {
      return { error: 'Invalid JSON in Stability AI response.' };
    }
    const reasons: unknown[] = Array.isArray(result?.finish_reasons) ? result.finish_reasons : [];
    if (
      result?.['amazon-bedrock-guardrailAction'] === 'INTERVENED' ||
      reasons.some((r) => typeof r === 'string' && r.startsWith('Filter reason:'))
    ) {
      return {
        error: 'Bedrock Stability AI filtered this request.',
        guardrails: { flagged: true },
      };
    }
    if (
      !reasons.length ||
      reasons.some((r) => r !== null) ||
      !Array.isArray(result.images) ||
      reasons.length !== result.images.length
    ) {
      return { error: 'Stability AI did not report successful image generation.' };
    }
    const images = [];
    for (const value of result.images) {
      const mimeType = imageType(value);
      if (!mimeType) {
        return { error: 'Invalid image in Stability AI response.' };
      }
      images.push({ data: `data:${mimeType};base64,${value}`, mimeType });
    }
    const region = getBedrockRuntimeBillingRegion(this.getRegion(), this.config.endpoint);
    const priced =
      region === 'us-west-2' || (usProfile && ['us-east-1', 'us-east-2'].includes(region));
    return {
      output: images[0].data,
      images,
      cost: priced && price !== undefined ? images.length * price : undefined,
    };
  }
}
