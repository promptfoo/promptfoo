import { fetchWithCache } from '../../cache';
import { parseDataUrl } from '../../util/dataUrl';
import {
  formatRateLimitErrorMessage,
  HttpRateLimitError,
  isAbortError,
} from '../../util/fetch/errors';
import { renderVarsInObject } from '../../util/render';
import {
  type DecisionGradingConfig,
  decisionLabelEntries,
  gradeDecisionScore,
  makeNoulOrScoreQuestion,
  readTextDecisionRubric,
  resolveDecisionThreshold,
} from '../decisionGrading';
import { resolveProviderEnv } from '../env';
import { getRequestTimeoutMs, waitForPromiseWithAbort } from '../shared';
import { GoogleAuthManager } from './auth';
import {
  type DecisionAnswers,
  decisionsQuestionsSchema,
  parseDecisionsResponse,
} from './decisionSchema';
import {
  DECISIONS_ROUTE_ERROR,
  GEMINI_DECISION_MODELS,
  VERTEX_DECISION_MODEL,
} from './modelCatalog';
import { getVertexApiHostForRegion } from './shared';
import {
  calculateGoogleCostFromUsage,
  getGoogleApiBaseUrl,
  getGoogleResponseServiceTier,
  getNativeGeminiApiKey,
  getVertexServiceTierHeaders,
  normalizeGoogleServiceTier,
} from './util';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderClassificationResponse,
  ProviderOptions,
  ProviderResponse,
} from '../../types/providers';
import type { GoogleProviderConfig } from './types';

type DecisionsConfig = GoogleProviderConfig & DecisionGradingConfig & { questions?: unknown };
type DecisionsResult =
  | (Omit<ProviderResponse, 'output' | 'error'> & { output: DecisionAnswers })
  | { error: string; metadata?: ProviderResponse['metadata'] };

const mediaTypes = new Set(['image', 'audio', 'video', 'document']);

// Headers can include the offending value in a TypeError, before we can redact it.
function requestHeaders(init?: HeadersInit, apiKey?: string) {
  try {
    const headers = new Headers(init);
    if (apiKey) {
      headers.set('x-goog-api-key', apiKey);
    }
    return headers;
  } catch {
    throw new Error('Invalid Gemini Decisions request headers.');
  }
}

function isContentBlock(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || !('type' in value)) {
    return false;
  }
  if (value.type === 'text') {
    return 'text' in value && typeof value.text === 'string';
  }
  return (
    typeof value.type === 'string' &&
    mediaTypes.has(value.type) &&
    (('uri' in value && typeof value.uri === 'string') ||
      ('data' in value && typeof value.data === 'string'))
  );
}

// Promptfoo loads image file vars as data URLs, but the API accepts only raw base64 `data`.
function toNativeBlock(block: Record<string, unknown>): Record<string, unknown> {
  const dataUrl = typeof block.data === 'string' ? parseDataUrl(block.data) : null;
  return dataUrl
    ? { ...block, data: dataUrl.base64Data, mime_type: block.mime_type ?? dataUrl.mimeType }
    : block;
}

// An ordinary JSON document can itself be the text being classified.
function parseDecisionInput(prompt: string): string | Record<string, unknown> | unknown[] {
  try {
    const value: unknown = JSON.parse(prompt);
    if (isContentBlock(value)) {
      return toNativeBlock(value);
    }
    if (Array.isArray(value) && value.length > 0 && value.every(isContentBlock)) {
      return value.map(toNativeBlock);
    }
  } catch {
    // Plain text is a native Decisions input.
  }
  return prompt;
}

export class GoogleDecisionsProvider implements ApiProvider {
  readonly config: DecisionsConfig;
  readonly handlesOwnRetries = true;

  constructor(
    readonly modelName: string,
    private readonly options: ProviderOptions<DecisionsConfig> = {},
  ) {
    this.config = options.config ?? {};
  }

  id(): string {
    return (
      this.options.id ?? `${this.config.vertexai ? 'vertex' : 'google'}:decisions:${this.modelName}`
    );
  }

  requiresApiKey(): boolean {
    return !this.config.vertexai && this.config.apiKeyRequired !== false;
  }

  getApiKey(): string | undefined {
    return this.config.vertexai ? undefined : getNativeGeminiApiKey(this.config, this.options.env);
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    if (context?.isGrading) {
      return this.grade(prompt, context, options);
    }
    const questions = context?.prompt?.config?.questions ?? this.config.questions;
    return this.ask(
      parseDecisionInput(prompt),
      renderVarsInObject(questions, context?.vars),
      options,
    );
  }

  private async grade(
    prompt: string,
    context: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    if (context.prompt.label !== 'llm-rubric') {
      return {
        error: `Gemini Decisions cannot grade \`${context.prompt.label}\` assertions. Use llm-rubric or classifier.`,
      };
    }
    const rubric = readTextDecisionRubric(prompt, context.vars, 'Gemini Decisions');
    if ('error' in rubric) {
      return rubric;
    }
    const { levels, threshold: configuredThreshold } = { ...this.config, ...context.prompt.config };
    const threshold = resolveDecisionThreshold(configuredThreshold);
    if (threshold === undefined) {
      return { error: 'Gemini Decisions threshold must be a number from 0 to 1.' };
    }
    const question = makeNoulOrScoreQuestion(rubric.instructions, levels);
    const result = await this.ask(rubric.input, { grade: question }, options);
    if ('error' in result) {
      return result;
    }
    const answer = result.output.grade;
    if (answer.type === 'choice') {
      return { error: 'Missing Gemini Decisions rubric score.' };
    }
    const top = question.type === 'score' ? question.criteria.length - 1 : 1;
    const { pass, score } = gradeDecisionScore(
      answer.type === 'noul' ? answer.noul : answer.score,
      top,
      threshold,
    );
    return {
      ...result,
      output: {
        pass,
        score,
        ...((!pass || context.binaryRubric) && {
          reason: `Gemini Decisions score ${score} ${pass ? '>=' : '<'} threshold ${threshold}`,
        }),
      },
    };
  }

  async callClassificationApi(
    prompt: string,
    options?: CallApiOptionsParams,
  ): Promise<ProviderClassificationResponse> {
    const { instructions, labels } = this.config;
    if (
      !instructions ||
      !labels ||
      typeof labels !== 'object' ||
      (Array.isArray(labels) &&
        (!labels.every((label) => typeof label === 'string') ||
          new Set(labels).size !== labels.length))
    ) {
      return { error: 'Gemini Decisions classifier requires instructions and distinct labels.' };
    }
    const criteria = Object.fromEntries(
      decisionLabelEntries(labels).map(([label, description]) => [label, description ?? '']),
    );
    const result = await this.ask(
      prompt,
      { classification: { type: 'choice', instructions, criteria } },
      options,
    );
    if ('error' in result) {
      return result;
    }
    const { output, ...response } = result;
    const answer = output.classification;
    return answer.type === 'choice'
      ? { ...response, classification: answer.probabilities }
      : { ...response, error: 'Missing Gemini Decisions classifier probabilities.' };
  }

  private async getEndpoint(signal?: AbortSignal) {
    const { config } = this;
    const { env } = this.options;
    if (!config.vertexai) {
      const apiKey = this.getApiKey()?.trim();
      if (!apiKey) {
        throw new Error(
          'Gemini Decisions requires an API key. Set GOOGLE_API_KEY or GEMINI_API_KEY, or configure apiKey.',
        );
      }
      const base = getGoogleApiBaseUrl(config, env).replace(/\/+$/, '');
      const headers = requestHeaders(config.headers, apiKey);
      return { url: `${base}/v1beta/decisions`, headers, secret: apiKey };
    }

    const region = GoogleAuthManager.resolveRegion(config, env, false, 'global');
    if (!['global', 'us', 'eu'].includes(region)) {
      throw new Error('Vertex Decisions requires region global, us or eu.');
    }
    const version = config.apiVersion ?? 'v1beta1';
    if (version !== 'v1beta1' && version !== 'v1') {
      throw new Error('Vertex Decisions requires apiVersion v1beta1 or v1.');
    }
    const headers = requestHeaders(
      getVertexServiceTierHeaders(config.service_tier, config.headers),
    );
    if (
      headers.has('host') ||
      config.apiHost ||
      config.apiBaseUrl ||
      resolveProviderEnv(env, ['VERTEX_API_HOST'])?.value
    ) {
      throw new Error('Vertex Decisions only supports Google-managed endpoints.');
    }
    const tier =
      headers.get('x-vertex-ai-llm-shared-request-type')?.toLowerCase() ??
      normalizeGoogleServiceTier(config.service_tier) ??
      'standard';
    if (tier !== 'priority' && tier !== 'standard') {
      throw new Error('Vertex Decisions supports standard and priority service tiers.');
    }
    if (config.apiKey || config.googleAuthOptions?.apiKey || headers.has('x-goog-api-key')) {
      throw new Error('Vertex Decisions requires Google OAuth. Remove the API key.');
    }
    // Auth errors can include credential contents before we have a token to redact.
    const authFailure = (error: unknown): never => {
      if (isAbortError(error)) {
        throw error;
      }
      throw new Error('Vertex Decisions authentication failed. Check Google Cloud credentials.');
    };
    const endpointFor = (project: string | null | undefined) => {
      if (!project || !/^[a-zA-Z0-9][a-zA-Z0-9.:-]*$/.test(project)) {
        throw new Error('Vertex Decisions requires a valid projectId or GOOGLE_CLOUD_PROJECT.');
      }
      return `https://${getVertexApiHostForRegion(region)}/${version}/projects/${encodeURIComponent(project)}/locations/${region}/decisions`;
    };
    const project = GoogleAuthManager.configuredProjectId(config, env);
    const configuredUrl = project && endpointFor(project);
    const oauthOptions = GoogleAuthManager.getScopedOAuthOptions(config, env);
    const { client, projectId } =
      await GoogleAuthManager.getOAuthClient(oauthOptions).catch(authFailure);
    signal?.throwIfAborted();
    const url = configuredUrl || endpointFor(projectId);
    let authHeaders: Headers;
    try {
      authHeaders = new Headers(await client.getRequestHeaders(url));
    } catch (error) {
      return authFailure(error);
    }
    const token = authHeaders.get('authorization')?.match(/^Bearer (.+)$/i)?.[1];
    if (!token) {
      throw new Error('Vertex Decisions requires a Google OAuth access token.');
    }
    // ADC can supply a quota project for user credentials. Service accounts
    // should omit it unless the caller explicitly chooses one.
    if (headers.has('x-goog-user-project')) {
      authHeaders.delete('x-goog-user-project');
    }
    authHeaders.forEach((value, key) => headers.set(key, value));
    return { url, headers, secret: token, region, tier };
  }

  private async ask(
    input: ReturnType<typeof parseDecisionInput>,
    questions: unknown,
    options?: CallApiOptionsParams,
  ): Promise<DecisionsResult> {
    const signal = options?.abortSignal;
    signal?.throwIfAborted();
    if (
      this.config.vertexai
        ? this.modelName !== VERTEX_DECISION_MODEL
        : !GEMINI_DECISION_MODELS.has(this.modelName)
    ) {
      return { error: DECISIONS_ROUTE_ERROR };
    }
    const parsed = decisionsQuestionsSchema.safeParse(questions);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return {
        error: `Invalid Gemini Decisions questions at ${['questions', ...issue.path].join('.')}: ${issue.message}`,
      };
    }
    let secret: string | undefined;
    const redact = (value: unknown) =>
      secret ? String(value).split(secret).join('[REDACTED]') : String(value);
    try {
      const endpoint = await waitForPromiseWithAbort(this.getEndpoint(signal), signal);
      signal?.throwIfAborted();
      secret = endpoint.secret;
      const { headers } = endpoint;
      headers.set('Content-Type', 'application/json');
      headers.set('x-promptfoo-silent', 'true');
      const {
        data,
        status,
        statusText,
        latencyMs,
        headers: responseHeaders,
      } = await fetchWithCache<{
        prompt_feedback?: { block_reason?: string };
        error?: { message?: unknown };
      } | null>(
        endpoint.url,
        {
          method: 'POST',
          redirect: 'error',
          headers,
          body: JSON.stringify({ model: this.modelName, input, questions: parsed.data }),
          signal,
        },
        this.config.timeoutMs ?? getRequestTimeoutMs(),
        'json',
        // Media URIs can contain temporary credentials. Keep the request out of the disk cache.
        true,
      );
      if (data?.prompt_feedback?.block_reason) {
        return {
          error: `Gemini Decisions input blocked: ${redact(data.prompt_feedback.block_reason)}`,
        };
      }
      if (status < 200 || status >= 300 || data?.error) {
        return {
          error: `Gemini Decisions API error (HTTP ${status}): ${redact(data?.error?.message ?? statusText)}`,
        };
      }
      const response = parseDecisionsResponse(data, parsed.data, this.modelName);
      if (!response) {
        return {
          error:
            'Invalid Gemini Decisions API response: answers or usage do not match the request.',
        };
      }
      const { usage } = response;
      return {
        output: response.answers,
        tokenUsage: {
          prompt: usage?.total_input_tokens,
          completion: usage?.total_output_tokens,
          total: usage?.total_tokens,
          numRequests: 1,
        },
        cost: calculateGoogleCostFromUsage(
          this.modelName,
          this.config,
          usage?.total_input_tokens,
          usage?.total_output_tokens ?? 0,
          !!this.config.vertexai,
          usage,
          getGoogleResponseServiceTier(responseHeaders, usage, this.config.vertexai),
          endpoint.region,
          endpoint.tier,
        ),
        latencyMs,
        raw: response,
      };
    } catch (error) {
      signal?.throwIfAborted();
      if (isAbortError(error)) {
        throw error;
      }
      if (error instanceof HttpRateLimitError) {
        return {
          error: redact(formatRateLimitErrorMessage(error)),
          metadata: {
            rateLimitKind: error.kind,
            http: {
              status: error.status,
              statusText: redact(error.statusText),
              headers:
                error.retryAfterMs === undefined
                  ? {}
                  : { 'retry-after-ms': String(error.retryAfterMs) },
            },
          },
        };
      }
      return {
        error: `Gemini Decisions API call failed: ${redact(error)}`,
      };
    }
  }
}
