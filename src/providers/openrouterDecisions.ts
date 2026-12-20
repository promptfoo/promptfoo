import { z } from 'zod';
import { fetchWithCache } from '../cache';
import { HttpRateLimitError, isAbortError } from '../util/fetch/errors';
import { isResponseHeadersObserverError } from '../util/fetch/responseHeadersObserver';
import { renderVarsInObject } from '../util/render';
import { sanitizeObject } from '../util/sanitizer';
import { resolveProviderApiKey } from './credentials';
import {
  type DecisionGradingConfig,
  decisionLabelEntries,
  gradeDecisionScore,
  makeNoulOrScoreQuestion,
  readTextDecisionRubric,
  resolveDecisionThreshold,
} from './decisionGrading';
import { getOpenAiGatewayRateLimitKind } from './openai/chat';
import { appendOpenAiApiPath } from './openai/util';
import { calculateOpenRouterResponseCost, getOpenRouterBillingMetadata } from './openrouterBilling';
import { parseAnswers, requestSchema } from './openrouterDecisionSchema';
import { getResponsesTokenUsage } from './responses/processor';
import { serializeProvider } from './serialization';
import { getRequestTimeoutMs } from './shared';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderClassificationResponse,
  ProviderOptions,
  ProviderResponse,
} from '../types/providers';
import type { OpenAiSharedOptions } from './openai/types';

type Config = OpenAiSharedOptions &
  DecisionGradingConfig &
  Partial<Omit<z.input<typeof requestSchema>, 'model'>> & { timeoutMs?: number };

type Result = Omit<ProviderResponse, 'output'> & { output?: ReturnType<typeof parseAnswers> };

const tokenCount = z.number().int().nonnegative();
const responseSchema = z.object({
  model: z.string().min(1),
  usage: z.object({
    cost: z.unknown().optional(),
    cost_details: z.unknown().optional(),
    is_byok: z.boolean().optional(),
    input_tokens: tokenCount,
    output_tokens: tokenCount,
    input_tokens_details: z.object({ cached_tokens: tokenCount.optional() }).optional(),
  }),
  truncated: z.boolean().optional(),
  answers: z.unknown(),
});

export class OpenRouterDecisionsProvider implements ApiProvider {
  readonly handlesOwnRetries = true;
  readonly config: Config;

  constructor(
    readonly modelName: string,
    private readonly options: ProviderOptions<Config> = {},
  ) {
    if (!modelName.trim()) {
      throw new Error('OpenRouter Decisions requires a model. Use openrouter:decisions:<model>.');
    }
    this.config = options.config ?? {};
  }

  id(): string {
    return this.options.id ?? `openrouter:decisions:${this.modelName}`;
  }

  toJSON() {
    return sanitizeObject(serializeProvider(this, 'openrouter:decisions'), { sanitizeUrls: true });
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    options?.abortSignal?.throwIfAborted();
    // Prompt config also contains test options. In particular, its `provider`
    // can be a grader with credentials, never OpenRouter routing preferences.
    const overrides = context?.prompt?.config;
    const config = this.config;
    if (!context?.isGrading) {
      const vars = { ...context?.vars, prompt };
      const state = overrides?.state ?? config.state;
      // Render caller-authored templates only. Never evaluate the rendered prompt as a template.
      return this.ask(
        state === undefined ? prompt : renderVarsInObject(state, vars),
        renderVarsInObject(overrides?.questions ?? config.questions, vars),
        options,
        renderVarsInObject(overrides?.assets ?? config.assets, vars),
      );
    }
    if (context.prompt.label !== 'llm-rubric') {
      return { error: 'OpenRouter Decisions supports llm-rubric and classifier assertions only.' };
    }
    if (context.hasGradingMedia) {
      return {
        error:
          'OpenRouter Decisions llm-rubric supports text output only. Use direct questions for media.',
      };
    }
    const rubric = readTextDecisionRubric(prompt, context.vars, 'OpenRouter Decisions');
    if ('error' in rubric) {
      return rubric;
    }
    if (!rubric.instructions.trim()) {
      return { error: 'Set the OpenRouter Decisions rubric in the llm-rubric assertion value.' };
    }
    const threshold = resolveDecisionThreshold(overrides?.threshold ?? config.threshold);
    if (threshold === undefined) {
      return { error: 'OpenRouter Decisions threshold must be a number from 0 to 1.' };
    }
    const levels = overrides?.levels ?? config.levels;
    if (levels !== undefined && !z.array(z.string().min(1)).min(2).safeParse(levels).success) {
      return {
        error:
          'OpenRouter Decisions levels must include at least two descriptions, ordered low to high.',
      };
    }
    const question = makeNoulOrScoreQuestion(rubric.instructions, levels);
    const { output, ...result } = await this.ask(rubric.input, { grade: question }, options);
    if (!output) {
      return result;
    }
    const answer = output.grade;
    if (answer.type !== 'noul' && answer.type !== 'score') {
      return { ...result, error: 'OpenRouter Decisions refused to grade the output.' };
    }
    const { pass, score } = gradeDecisionScore(
      answer.type === 'noul' ? answer.noul : answer.score,
      question.type === 'score' ? question.criteria.length - 1 : 1,
      threshold,
    );
    return {
      ...result,
      output: {
        pass,
        score,
        reason: `OpenRouter Decisions score ${score} ${pass ? '>=' : '<'} ${threshold}`,
      },
    };
  }

  async callClassificationApi(
    prompt: string,
    options?: CallApiOptionsParams,
  ): Promise<ProviderClassificationResponse> {
    options?.abortSignal?.throwIfAborted();
    const { labels, instructions } = this.config;
    if (
      !instructions ||
      !labels ||
      typeof labels !== 'object' ||
      Object.keys(labels).length < 2 ||
      (Array.isArray(labels) &&
        (!labels.every((label) => typeof label === 'string') ||
          new Set(labels).size !== labels.length))
    ) {
      return {
        error: 'OpenRouter Decisions classifier requires instructions and distinct labels.',
      };
    }
    const criteria = Object.fromEntries(
      decisionLabelEntries(labels).map(([label, text]) => [label, text ?? label]),
    );
    const { output, ...result } = await this.ask(
      prompt,
      { classification: { type: 'choice', instructions, criteria } },
      options,
    );
    if (!output) {
      return result;
    }
    const answer = output.classification;
    // OpenRouter allows a choice without probabilities. A winning label alone
    // cannot establish whether a classifier threshold has been met.
    if (answer.type !== 'choice' || !answer.probabilities) {
      return { ...result, error: 'OpenRouter Decisions classifier requires choice probabilities.' };
    }
    return { ...result, classification: answer.probabilities };
  }

  private async ask(
    state: unknown,
    questions: unknown,
    options?: CallApiOptionsParams,
    assets?: unknown,
  ): Promise<Result> {
    const signal = options?.abortSignal;
    signal?.throwIfAborted();
    const parsed = requestSchema.safeParse({
      model: this.modelName,
      state,
      questions,
      assets,
      reference_date: this.config.reference_date,
      provider: this.config.provider,
      session_id: this.config.session_id,
      user: this.config.user,
      trace: this.config.trace,
    });
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return {
        error: `Invalid OpenRouter Decisions request at ${issue.path.join('.')}: ${issue.message}`,
      };
    }
    // Keep credentials and endpoint provider-scoped, even if a prompt overrides questions.
    const apiKey = resolveProviderApiKey(this.config, this.options.env, ['OPENROUTER_API_KEY']);
    const baseUrl = this.config.apiBaseUrl || 'https://openrouter.ai/api/v1';
    try {
      const headers = new Headers(this.config.headers);
      if (!headers.has('Authorization')) {
        if (apiKey) {
          headers.set('Authorization', `Bearer ${apiKey}`);
        } else if (this.config.apiKeyRequired !== false) {
          return {
            error: 'OpenRouter Decisions requires OPENROUTER_API_KEY or a configured API key.',
          };
        }
      }
      headers.set('Content-Type', 'application/json');
      headers.set('x-promptfoo-silent', 'true');
      const { data, status, latencyMs } = await fetchWithCache(
        appendOpenAiApiPath(baseUrl, 'decisions'),
        { method: 'POST', headers, body: JSON.stringify(parsed.data), redirect: 'error', signal },
        this.config.timeoutMs ?? getRequestTimeoutMs(),
        'json',
        // State and assets can contain signed URLs. Do not persist requests or responses.
        true,
        this.config.maxRetries,
        (response) => {
          if (
            response.status >= 200 &&
            response.status < 300 &&
            response.headers &&
            getOpenAiGatewayRateLimitKind(response.data) !== 'quota'
          ) {
            options?.onResponseHeaders?.(response.headers);
          }
        },
        options?.onResponseHeaders
          ? (backoff) => options.onResponseHeaders?.(backoff.headers, backoff)
          : undefined,
      );
      signal?.throwIfAborted();
      if (status < 200 || status >= 300 || (data && typeof data === 'object' && 'error' in data)) {
        const rateLimitKind =
          getOpenAiGatewayRateLimitKind(data) ?? (status === 429 ? 'rate_limit' : undefined);
        // Gateways can echo credentials and asset URLs in errors.
        return {
          error: `OpenRouter Decisions API error (HTTP ${status}). Check model access and supported question types.`,
          metadata: { rateLimitKind, http: { status, statusText: '', headers: {} } },
        };
      }
      const response = responseSchema.safeParse(data);
      if (!response.success) {
        return { error: 'Invalid OpenRouter Decisions response or token usage.' };
      }
      const { usage, truncated, answers } = response.data;
      const result = {
        tokenUsage: getResponsesTokenUsage({ usage }, false),
        cost: calculateOpenRouterResponseCost({ usage }, this.config, 'responses'),
        metadata: { model: response.data.model, ...getOpenRouterBillingMetadata({ usage }) },
        latencyMs,
      };
      if (truncated) {
        return {
          ...result,
          error: 'OpenRouter Decisions read only part of the state. Shorten the input.',
        };
      }
      try {
        const output = parseAnswers(parsed.data.questions, answers);
        return {
          ...result,
          output,
          ...(Object.values(output).every((answer) => answer.type === 'refusal') && {
            isRefusal: true,
          }),
        };
      } catch {
        return {
          ...result,
          error: 'Invalid OpenRouter Decisions answers for the requested questions.',
        };
      }
    } catch (error) {
      if (isResponseHeadersObserverError(options?.onResponseHeaders, error)) {
        throw error;
      }
      signal?.throwIfAborted();
      if (isAbortError(error)) {
        throw error;
      }
      if (error instanceof HttpRateLimitError) {
        return {
          error: `OpenRouter Decisions API error (HTTP ${error.status}, ${error.kind}).`,
          metadata: {
            rateLimitKind: error.kind,
            http: {
              status: error.status,
              statusText: '',
              headers:
                error.retryAfterMs === undefined
                  ? {}
                  : { 'retry-after-ms': String(error.retryAfterMs) },
            },
          },
        };
      }
      return {
        error: 'OpenRouter Decisions request failed. Check the endpoint and network connection.',
      };
    }
  }
}
