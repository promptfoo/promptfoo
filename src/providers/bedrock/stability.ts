import { extractBase64FromDataUrl, toDataUri } from '../../util/dataUrl';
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
  ['us.stability.stable-style-transfer-v1:0', 0.08],
]);

function readImage(value: unknown) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    return undefined;
  }
  const header = Buffer.from(value.slice(0, 16), 'base64');
  let mimeType: string;
  if (header.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
    mimeType = 'image/png';
  } else if (header.subarray(0, 3).toString('hex') === 'ffd8ff') {
    mimeType = 'image/jpeg';
  } else if (
    header.toString('latin1', 0, 4) === 'RIFF' &&
    header.toString('latin1', 8) === 'WEBP'
  ) {
    mimeType = 'image/webp';
  } else {
    return undefined;
  }
  return { data: toDataUri(mimeType, value), mimeType };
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
    const price = PRICES.get(this.modelName);
    if (price === undefined) {
      return {
        error: PRICES.has(`us.${this.modelName}`)
          ? `Use bedrock:us.${this.modelName} for this image service.`
          : 'Unsupported Stability AI model ID on Bedrock.',
      };
    }
    const guardrail = this.getGuardrailSettings(context?.prompt?.config);
    if (guardrail.guardrailIdentifier || guardrail.guardrailVersion) {
      return { error: 'This Stability AI image provider does not support Bedrock guardrails.' };
    }
    let params: Record<string, unknown> = { prompt };
    if (prompt.trimStart().startsWith('{')) {
      try {
        params = JSON.parse(prompt);
      } catch {
        return { error: 'Invalid JSON object in Stability AI request.' };
      }
      for (const key of ['image', 'mask', 'init_image', 'style_image']) {
        const input = params[key];
        if (typeof input === 'string') {
          params[key] = extractBase64FromDataUrl(input);
        }
      }
    }

    options?.abortSignal?.throwIfAborted();
    let response;
    try {
      const bedrock = await this.getBedrockInstance();
      response = await bedrock.invokeModel(
        {
          modelId: this.modelName,
          contentType: 'application/json',
          accept: 'application/json',
          body: JSON.stringify(params),
        },
        { abortSignal: options?.abortSignal },
      );
    } catch (err) {
      options?.abortSignal?.throwIfAborted();
      // Validation errors can contain the input image. Only surface the HTTP status.
      const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata
        ?.httpStatusCode;
      return {
        error: `Bedrock Stability AI invocation failed${Number.isInteger(status) ? ` (HTTP ${status})` : ''}. Check model access, region and request parameters.`,
      };
    }
    let result;
    try {
      result = JSON.parse(response.body.transformToString());
    } catch {
      return { error: 'Invalid JSON in Stability AI response.' };
    }
    if (result?.['amazon-bedrock-guardrailAction'] === 'INTERVENED') {
      return { error: 'Bedrock blocked this image request.', guardrails: { flagged: true } };
    }
    if (
      result?.finish_reasons !== undefined &&
      (!Array.isArray(result.finish_reasons) ||
        result.finish_reasons.some((reason: unknown) => reason !== null))
    ) {
      return { error: 'Stability AI filtered the request or failed to generate an image.' };
    }
    const images = [];
    if (Array.isArray(result?.images)) {
      for (const value of result.images) {
        const image = readImage(value);
        if (!image) {
          return { error: 'Invalid image in Stability AI response.' };
        }
        images.push(image);
      }
    }
    if (!images.length) {
      return { error: 'No images in Stability AI response.' };
    }
    const region = getBedrockRuntimeBillingRegion(this.getRegion(), this.config.endpoint);
    const priced =
      region === 'us-west-2' ||
      (this.modelName.startsWith('us.') && ['us-east-1', 'us-east-2'].includes(region));
    return { output: images[0].data, images, ...(priced ? { cost: images.length * price } : {}) };
  }
}
