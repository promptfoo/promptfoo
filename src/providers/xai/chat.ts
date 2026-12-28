import logger from '../../logger';
import { isCallerAbortError } from '../../util/fetch/requestSignal';
import { preserveResponseHeadersObserverErrorResponse } from '../../util/fetch/responseHeadersObserver';
import { renderVarsInObject } from '../../util/index';
import invariant from '../../util/invariant';
import { isNonNegativeFiniteNumber } from '../billing';
import { type OpenAiChatCompletionCostData, OpenAiChatCompletionProvider } from '../openai/chat';
import { assertChatHasNoResponseHistory } from '../openai/routing';
import { serializeProvider } from '../serialization';
import {
  clampCachedTokens,
  getOpenAIChatOutputLimitFromEnv,
  getOpenAICompletionTokenLimitFromEnv,
  resolveDirectTestVariable,
  throwIfAborted,
} from '../shared';

import type { CallApiContextParams, ProviderOptions } from '../../types/index';
import type { OpenAiCompletionOptions } from '../openai/types';

/**
 * xAI Agent Tools API - server-side tool types.
 *
 * Agent tools run through the Responses API. This chat-completions provider keeps
 * support for legacy `search_parameters`. Current models use Responses by
 * default via `xai:<model>`.
 *
 * See: https://docs.x.ai/developers/tools/overview
 */
export interface XAIWebSearchTool {
  type: 'web_search';
  filters?: {
    /** Only search within these domains (max 5). Cannot be used with excluded_domains. */
    allowed_domains?: string[];
    /** Exclude these domains from search (max 5). Cannot be used with allowed_domains. */
    excluded_domains?: string[];
  };
  /** Enable the model to view and analyze images encountered during search */
  enable_image_understanding?: boolean;
}

export interface XAIXSearchTool {
  type: 'x_search';
  /** Only consider posts from these X handles (max 10). Cannot be used with excluded_x_handles. */
  allowed_x_handles?: string[];
  /** Exclude posts from these X handles (max 10). Cannot be used with allowed_x_handles. */
  excluded_x_handles?: string[];
  /** Start date for search results (ISO8601 format: YYYY-MM-DD) */
  from_date?: string;
  /** End date for search results (ISO8601 format: YYYY-MM-DD) */
  to_date?: string;
  /** Enable the model to view and analyze images in X posts */
  enable_image_understanding?: boolean;
  /** Enable the model to view and analyze videos in X posts */
  enable_video_understanding?: boolean;
}

export interface XAICodeExecutionTool {
  type: 'code_execution' | 'code_interpreter';
}

export interface XAICollectionsSearchTool {
  type: 'collections_search' | 'file_search';
  /** Collection IDs to search within */
  collection_ids?: string[];
}

export interface XAIMCPTool {
  type: 'mcp';
  /** URL of the MCP server */
  server_url: string;
  /** Optional label for the MCP server */
  server_label?: string;
  /** Headers to send with MCP requests */
  headers?: Record<string, string>;
  /** Allowed tools from this MCP server */
  allowed_tools?: string[];
}

export type XAIAgentTool =
  | XAIWebSearchTool
  | XAIXSearchTool
  | XAICodeExecutionTool
  | XAICollectionsSearchTool
  | XAIMCPTool;

export interface XAICostConfig {
  /** Custom per-token cost override for both input and output tokens. */
  cost?: number;
  /** Custom per-token input cost override. Takes precedence over cost. */
  inputCost?: number;
  /** Custom per-token output cost override. Takes precedence over cost. */
  outputCost?: number;
  /** Custom per-token cost for prompt tokens served from xAI's prompt cache. */
  cacheReadCost?: number;
}

type XAIModelCost = {
  input: number;
  output: number;
  cache_read?: number;
  longContext?: {
    threshold: number;
    input: number;
    output: number;
    cache_read?: number;
  };
};

type XAIModel = {
  id: string;
  responses?: boolean;
  cost: XAIModelCost;
  aliases?: string[];
};

export type XAIServiceTier = 'default' | 'priority';

export function assertXAIServiceTier(serviceTier: unknown): void {
  if (serviceTier !== undefined && serviceTier !== 'default' && serviceTier !== 'priority') {
    throw new Error('Invalid xAI service_tier. Use "default" or "priority".');
  }
}

type XAIConfig = Omit<OpenAiCompletionOptions, 'service_tier'> & {
  region?: string;
  reasoning_effort?: 'none' | 'low' | 'medium' | 'high' | 'xhigh';
  service_tier?: XAIServiceTier;
  search_parameters?: Record<string, any>;
  /** xAI Agent Tools - server-side tools for agentic workflows */
  agent_tools?: XAIAgentTool[];
} & XAICostConfig;

// Pricing is sourced from https://docs.x.ai/developers/pricing. Response billing
// uses the same $1e-10 scale in `usage.cost_in_usd_ticks`.
const GROK_43_AND_420_LONG_CONTEXT_COST = {
  threshold: 200_000,
  input: 2.5 / 1e6,
  output: 5 / 1e6,
  cache_read: 0.4 / 1e6,
};

export const XAI_CHAT_MODELS: XAIModel[] = [
  ...modelsWithCost(
    [
      // Grok 4.7 (500K context): https://docs.x.ai/developers/release-notes
      { id: 'grok-4.7', responses: true },
      // Grok 4.6 Models (500K context).
      // xAI publishes no aliases for this id — `grok-4.6-latest` 404s on
      // /v1/language-models — so none are listed here.
      { id: 'grok-4.6', responses: true },
    ],
    {
      input: 2.0 / 1e6,
      output: 6.0 / 1e6,
      cache_read: 0.5 / 1e6,
      longContext: {
        threshold: 200_000,
        input: 4.0 / 1e6,
        output: 12.0 / 1e6,
        cache_read: 1.0 / 1e6,
      },
    },
  ),
  // Grok 4.5 Models (500K context)
  {
    id: 'grok-4.5',
    responses: true,
    cost: {
      input: 2.0 / 1e6,
      output: 6.0 / 1e6,
      // Verified live 2026-08-31 against usage.cost_in_usd_ticks on a cache hit:
      // grok-4.5 reads cached prompt tokens at $0.30/1M, not $0.50/1M. The
      // $0.50 rate belongs to grok-4.6.
      cache_read: 0.3 / 1e6,
      longContext: {
        threshold: 200_000,
        input: 4.0 / 1e6,
        output: 12.0 / 1e6,
        cache_read: 0.6 / 1e6,
      },
    },
    aliases: ['grok-4.5-latest', 'grok-build-latest'],
  },
  ...modelsWithCost(
    [
      // Grok 4.20 Models
      {
        id: 'grok-4.20-0309-reasoning',
        responses: true,
        aliases: [
          'grok-4.20',
          'grok-4.20-reasoning',
          'grok-4.20-reasoning-latest',
          'grok-4.20-0309',
          'grok-4.20-beta',
          'grok-4.20-beta-0309',
          'grok-4.20-beta-0309-reasoning',
          'grok-4.20-beta-latest',
          'grok-4.20-beta-latest-reasoning',
          'grok-4.20-beta-reasoning',
          'grok-4.20-experimental-beta-0304',
          'grok-4.20-experimental-beta-0304-reasoning',
          'grok-4.20-experimental-beta-latest',
          'grok-4.20-experimental-beta-reasoning-latest',
          'grok-4.20-reasoning-gv2',
        ],
      },
      {
        id: 'grok-4.20-0309-non-reasoning',
        responses: true,
        aliases: [
          'grok-4.20-non-reasoning',
          'grok-4.20-non-reasoning-latest',
          'grok-4.20-beta-non-reasoning',
          'grok-4.20-beta-latest-non-reasoning',
          'grok-4.20-beta-0309-non-reasoning',
          'grok-4.20-experimental-beta-0304-non-reasoning',
          'grok-4.20-experimental-beta-non-reasoning-latest',
          'grok-4.20-non-reasoning-gv2',
        ],
      },
      {
        id: 'grok-4.20-multi-agent-0309',
        responses: true,
        aliases: [
          'grok-4.20-multi-agent',
          'grok-4.20-multi-agent-latest',
          'grok-4.20-multi-agent-beta-latest',
          'grok-4.20-multi-agent-beta-0309',
          'grok-4.20-multi-agent-experimental-beta-0304',
          'grok-4.20-multi-agent-experimental-beta-latest',
        ],
      },
      // Grok 4.3 Models
      {
        id: 'grok-4.3',
        responses: true,
        aliases: ['grok-4.3-latest', 'grok-latest'],
      },
    ],
    {
      input: 1.25 / 1e6,
      output: 2.5 / 1e6,
      cache_read: 0.2 / 1e6,
      longContext: GROK_43_AND_420_LONG_CONTEXT_COST,
    },
  ),
  ...modelsWithCost(
    [
      // Grok 4.1 Fast Models (2M context window)
      {
        id: 'grok-4-1-fast-reasoning',
        aliases: ['grok-4-1-fast', 'grok-4-1-fast-latest', 'grok-4-1-fast-reasoning-latest'],
      },
      {
        id: 'grok-4-1-fast-non-reasoning',
        aliases: ['grok-4-1-fast-non-reasoning-latest'],
      },
    ],
    {
      input: 0.2 / 1e6,
      output: 0.5 / 1e6,
      cache_read: 0.05 / 1e6,
    },
  ),
  // Grok Build Models
  {
    id: 'grok-build-0.1',
    responses: true,
    cost: {
      input: 1.0 / 1e6,
      output: 2.0 / 1e6,
      cache_read: 0.2 / 1e6,
      longContext: {
        threshold: 200_000,
        input: 2.0 / 1e6,
        output: 4.0 / 1e6,
        cache_read: 0.4 / 1e6,
      },
    },
    aliases: ['grok-code-fast-1', 'grok-code-fast', 'grok-code-fast-1-0825'],
  },
  ...modelsWithCost(
    [
      // Grok-4 Fast Models (2M context window)
      {
        id: 'grok-4-fast-reasoning',
        aliases: ['grok-4-fast', 'grok-4-fast-latest', 'grok-4-fast-reasoning-latest'],
      },
      {
        id: 'grok-4-fast-non-reasoning',
        aliases: ['grok-4-fast-non-reasoning-latest'],
      },
    ],
    {
      input: 0.2 / 1e6,
      output: 0.5 / 1e6,
      cache_read: 0.05 / 1e6,
    },
  ),
  ...modelsWithCost(
    [
      // Grok-4 Models
      {
        id: 'grok-4-0709',
        aliases: ['grok-4', 'grok-4-latest'],
      },
      // Grok-3 Models
      {
        id: 'grok-3-beta',
        aliases: ['grok-3', 'grok-3-latest'],
      },
      {
        id: 'grok-3-fast-beta',
        aliases: ['grok-3-fast', 'grok-3-fast-latest'],
      },
    ],
    {
      input: 3.0 / 1e6,
      output: 15.0 / 1e6,
      cache_read: 0.75 / 1e6,
    },
  ),
  ...modelsWithCost(
    [
      {
        id: 'grok-3-mini-beta',
        aliases: ['grok-3-mini', 'grok-3-mini-latest'],
      },
      {
        id: 'grok-3-mini-fast-beta',
        aliases: ['grok-3-mini-fast', 'grok-3-mini-fast-latest'],
      },
    ],
    {
      input: 0.3 / 1e6,
      output: 0.5 / 1e6,
      cache_read: 0.075 / 1e6,
    },
  ),
  ...modelsWithCost(
    [
      // Grok-2 Models
      {
        id: 'grok-2-1212',
        aliases: ['grok-2', 'grok-2-latest'],
      },
      {
        id: 'grok-2-vision-1212',
        aliases: ['grok-2-vision', 'grok-2-vision-latest'],
      },
    ],
    {
      input: 2.0 / 1e6,
      output: 10.0 / 1e6,
    },
  ),
  ...modelsWithCost(
    [
      // Legacy models
      { id: 'grok-beta' },
      { id: 'grok-vision-beta' },
    ],
    {
      input: 5.0 / 1e6,
      output: 15.0 / 1e6,
    },
  ),
];

// xAI's May 15, 2026 migration guide confirms the following behaviour for the
// listed legacy chat slugs: requests continue to work after
// the cutoff but redirect to grok-4.3 (low reasoning effort for the reasoning
// variants, none for the non-reasoning variants) and are billed at standard
// grok-4.3 pricing ($1.25 / 1M input, $2.50 / 1M output). The set mirrors
// the retired model families that share that target. Grok Code Fast is excluded:
// its aliases route to Grok Build 0.1 instead.
const GROK_43_REDIRECTED_CHAT_MODELS = new Set([
  // grok-4-1-fast-{reasoning,non-reasoning} family
  'grok-4-1-fast-reasoning',
  'grok-4-1-fast-non-reasoning',
  'grok-4-1-fast',
  'grok-4-1-fast-latest',
  'grok-4-1-fast-reasoning-latest',
  'grok-4-1-fast-non-reasoning-latest',
  // grok-4-fast-{reasoning,non-reasoning} family
  'grok-4-fast-reasoning',
  'grok-4-fast-non-reasoning',
  'grok-4-fast',
  'grok-4-fast-latest',
  'grok-4-fast-reasoning-latest',
  'grok-4-fast-non-reasoning-latest',
  // grok-4 (0709) family
  'grok-4-0709',
  'grok-4',
  'grok-4-latest',
  // NOTE: the grok-code-fast family is NOT redirected here — xAI's current docs
  // list those slugs as aliases of grok-build-0.1, which has its own pricing.
  // grok-3 family — xAI's catalog collapses every -beta/-fast variant into
  // the same id, so they all share the post-retirement billing target.
  'grok-3',
  'grok-3-latest',
  'grok-3-beta',
  'grok-3-fast',
  'grok-3-fast-latest',
  'grok-3-fast-beta',
]);

export const GROK_3_MINI_MODELS = [
  'grok-3-mini-beta',
  'grok-3-mini',
  'grok-3-mini-latest',
  'grok-3-mini-fast-beta',
  'grok-3-mini-fast',
  'grok-3-mini-fast-latest',
];

// Models that support reasoning_effort on the chat-completions-compatible API.
// Grok 4.6 and 4.7 additionally support `xhigh`; Grok 4.3 accepts `none`.
export const GROK_REASONING_EFFORT_MODELS = [
  'grok-4.7',
  'grok-4.6',
  'grok-4.5',
  'grok-4.5-latest',
  'grok-build-latest',
  'grok-4.3',
  'grok-4.3-latest',
  'grok-latest',
  'grok-3-mini-beta',
  'grok-3-mini',
  'grok-3-mini-latest',
  'grok-3-mini-fast-beta',
  'grok-3-mini-fast',
  'grok-3-mini-fast-latest',
];

// Grok 4.5 and newer models cannot disable reasoning. Keep the original export name.
export const GROK_45_MODELS: ReadonlySet<string> = new Set([
  'grok-4.7',
  'grok-4.6',
  'grok-4.5',
  'grok-4.5-latest',
  'grok-build-latest',
]);

export class XAIRequestConfigError extends Error {}

export function omitUnsupportedXAISampling(model: string, body: Record<string, unknown>) {
  if (GROK_4_MODELS.includes(model)) {
    delete body.presence_penalty;
    delete body.frequency_penalty;
    delete body.stop;
  }
}

export function validateXAIReasoningEffort(
  modelName: string,
  effort: unknown,
  parameter: 'reasoning_effort' | 'reasoning.effort',
): void {
  const supportsNone = ['grok-4.3', 'grok-4.3-latest', 'grok-latest'].includes(modelName);
  if ((!GROK_45_MODELS.has(modelName) && !supportsNone) || effort === undefined) {
    return;
  }

  const supportsXHigh = modelName === 'grok-4.7' || modelName === 'grok-4.6';
  const allowed = supportsXHigh
    ? ['low', 'medium', 'high', 'xhigh']
    : supportsNone
      ? ['none', 'low', 'medium', 'high']
      : ['low', 'medium', 'high'];
  if (typeof effort !== 'string' || !allowed.includes(effort)) {
    const choices = supportsXHigh
      ? '"low", "medium", "high", or "xhigh"'
      : supportsNone
        ? '"none", "low", "medium", or "high"'
        : '"low", "medium", or "high"';
    const guidance = supportsNone
      ? `Use ${choices}, or omit ${parameter}.`
      : `Use ${choices}, or omit ${parameter} to use the default "high".`;
    throw new XAIRequestConfigError(
      `xAI model ${modelName} does not support ${parameter} with the supplied value. ${guidance}`,
    );
  }
}

export function resolveGrok47ReasoningEffort(
  value: unknown,
  vars?: Record<string, unknown>,
): string | undefined {
  if (value == null) {
    return undefined;
  }
  value = resolveDirectTestVariable(value, vars);
  if (typeof value === 'string' && ['none', 'low', 'medium', 'high', 'xhigh'].includes(value)) {
    return value;
  }
  throw new XAIRequestConfigError(
    'xAI Grok 4.7 reasoning effort must be a supported value or a simple test variable',
  );
}

// All reasoning models, including older families that reason without a tunable effort knob.
export const GROK_REASONING_MODELS = [
  // Grok 4.7
  'grok-4.7',
  // Grok 4.6
  'grok-4.6',
  // Grok 4.5
  'grok-4.5',
  'grok-4.5-latest',
  'grok-build-latest',
  // Grok 4.20
  'grok-4.20-0309-reasoning',
  'grok-4.20-reasoning',
  'grok-4.20',
  'grok-4.20-reasoning-latest',
  'grok-4.20-0309',
  'grok-4.20-beta',
  'grok-4.20-beta-0309',
  'grok-4.20-beta-0309-reasoning',
  'grok-4.20-beta-latest',
  'grok-4.20-beta-latest-reasoning',
  'grok-4.20-beta-reasoning',
  'grok-4.20-experimental-beta-0304',
  'grok-4.20-experimental-beta-0304-reasoning',
  'grok-4.20-experimental-beta-latest',
  'grok-4.20-experimental-beta-reasoning-latest',
  'grok-4.20-reasoning-gv2',
  'grok-4.20-multi-agent-0309',
  'grok-4.20-multi-agent',
  'grok-4.20-multi-agent-latest',
  'grok-4.20-multi-agent-beta-latest',
  'grok-4.20-multi-agent-beta-0309',
  'grok-4.20-multi-agent-experimental-beta-0304',
  'grok-4.20-multi-agent-experimental-beta-latest',
  // Grok 4.3
  'grok-4.3',
  'grok-4.3-latest',
  'grok-latest',
  // Grok 4.1 Fast reasoning
  'grok-4-1-fast-reasoning',
  'grok-4-1-fast',
  'grok-4-1-fast-latest',
  'grok-4-1-fast-reasoning-latest',
  'grok-build-0.1',
  'grok-code-fast-1',
  'grok-code-fast',
  'grok-code-fast-1-0825',
  // Grok 4 Fast reasoning
  'grok-4-fast-reasoning',
  'grok-4-fast',
  'grok-4-fast-latest',
  'grok-4-fast-reasoning-latest',
  // Grok 4
  'grok-4-0709',
  'grok-4',
  'grok-4-latest',
  // Grok 3 mini
  'grok-3-mini-beta',
  'grok-3-mini',
  'grok-3-mini-latest',
  'grok-3-mini-fast-beta',
  'grok-3-mini-fast',
  'grok-3-mini-fast-latest',
];

const GROK_BUILD_CHAT_MODELS = new Set([
  'grok-build-0.1',
  'grok-code-fast-1',
  'grok-code-fast',
  'grok-code-fast-1-0825',
]);

// Grok-4+ models that have specific sampling-parameter restrictions.
export const GROK_4_MODELS = [
  // Grok 4.7 rejects presence_penalty, frequency_penalty, and stop.
  'grok-4.7',
  // Grok 4.6 (rejects presence_penalty, frequency_penalty, and stop; verified live 2026-08-31)
  'grok-4.6',
  // Grok 4.5 (rejects presence_penalty, frequency_penalty, and stop; verified live 2026-07-09)
  'grok-4.5',
  'grok-4.5-latest',
  'grok-build-latest',
  // Grok 4.20
  'grok-4.20-0309-reasoning',
  'grok-4.20-reasoning',
  'grok-4.20',
  'grok-4.20-reasoning-latest',
  'grok-4.20-0309',
  'grok-4.20-beta',
  'grok-4.20-beta-0309',
  'grok-4.20-beta-0309-reasoning',
  'grok-4.20-beta-latest',
  'grok-4.20-beta-latest-reasoning',
  'grok-4.20-beta-reasoning',
  'grok-4.20-experimental-beta-0304',
  'grok-4.20-experimental-beta-0304-reasoning',
  'grok-4.20-experimental-beta-latest',
  'grok-4.20-experimental-beta-reasoning-latest',
  'grok-4.20-reasoning-gv2',
  'grok-4.20-0309-non-reasoning',
  'grok-4.20-non-reasoning',
  'grok-4.20-non-reasoning-latest',
  'grok-4.20-beta-non-reasoning',
  'grok-4.20-beta-latest-non-reasoning',
  'grok-4.20-beta-0309-non-reasoning',
  'grok-4.20-experimental-beta-0304-non-reasoning',
  'grok-4.20-experimental-beta-non-reasoning-latest',
  'grok-4.20-non-reasoning-gv2',
  'grok-4.20-multi-agent-0309',
  'grok-4.20-multi-agent',
  'grok-4.20-multi-agent-latest',
  'grok-4.20-multi-agent-beta-latest',
  'grok-4.20-multi-agent-beta-0309',
  'grok-4.20-multi-agent-experimental-beta-0304',
  'grok-4.20-multi-agent-experimental-beta-latest',
  // Grok 4.3
  'grok-4.3',
  'grok-4.3-latest',
  'grok-latest',
  // Grok 4.1 Fast
  'grok-4-1-fast-reasoning',
  'grok-4-1-fast',
  'grok-4-1-fast-latest',
  'grok-4-1-fast-reasoning-latest',
  'grok-4-1-fast-non-reasoning',
  'grok-4-1-fast-non-reasoning-latest',
  // Grok Build and retired Grok Code Fast aliases
  'grok-build-0.1',
  'grok-code-fast-1',
  'grok-code-fast',
  'grok-code-fast-1-0825',
  // Grok 4 Fast
  'grok-4-fast-reasoning',
  'grok-4-fast',
  'grok-4-fast-latest',
  'grok-4-fast-reasoning-latest',
  'grok-4-fast-non-reasoning',
  'grok-4-fast-non-reasoning-latest',
  // Grok 4
  'grok-4-0709',
  'grok-4',
  'grok-4-latest',
];

/**
 * Calculate xAI Grok cost based on model name and token usage
 */
export function calculateXAICost(
  modelName: string,
  config: XAICostConfig,
  promptTokens?: number,
  completionTokens?: number,
  reasoningTokens?: number,
  cachedTokens?: number,
  options?: {
    /** Grok 4.7 and 4.6 catalog prices are 10% higher on the official US endpoint. */
    apiUrl?: string;
    /**
     * Set when `completion_tokens` EXCLUDES reasoning tokens, so reasoning must be
     * billed on top at the output rate. xAI's chat-completions endpoint reports
     * tokens this way (total_tokens = prompt + completion + reasoning) and bills
     * reasoning at the output rate — verified live against `usage.cost_in_usd_ticks`
     * for grok-4.5, grok-4.3, grok-4.20, and grok-build-0.1 on 2026-07-09. The
     * Responses API keeps the OpenAI convention (`output_tokens` includes
     * reasoning), so it must NOT set this flag or reasoning is double-counted.
     */
    reasoningBilledSeparately?: boolean;
    /** The response-confirmed processing tier. Priority processing doubles catalog token rates. */
    serviceTier?: XAIServiceTier;
  },
): number | undefined {
  if (
    !isNonNegativeFiniteNumber(promptTokens) ||
    (completionTokens !== undefined && !isNonNegativeFiniteNumber(completionTokens)) ||
    (reasoningTokens !== undefined && !isNonNegativeFiniteNumber(reasoningTokens))
  ) {
    return undefined;
  }

  const completion = completionTokens ?? 0;
  // Default (Responses API / OpenAI convention): completion tokens already include
  // reasoning tokens; bill completion at the output rate and fall back to reasoning
  // tokens only for a reasoning-only turn so it is not billed as free.
  const billableOutputTokens = options?.reasoningBilledSeparately
    ? completion + (reasoningTokens ?? 0)
    : completion > 0
      ? completion
      : (reasoningTokens ?? 0);
  if (
    !Number.isFinite(billableOutputTokens) ||
    (promptTokens === 0 && billableOutputTokens === 0)
  ) {
    return undefined;
  }

  const model = GROK_43_REDIRECTED_CHAT_MODELS.has(modelName)
    ? XAI_CHAT_MODELS.find((m) => m.id === 'grok-4.3')
    : XAI_CHAT_MODELS.find(
        (m) => m.id === modelName || (m.aliases && m.aliases.includes(modelName)),
      );
  const inputCostOverride = config.inputCost ?? config.cost;
  // xAI's language-model REST schema defines long_context_threshold as the token
  // count "at or above" which long-context prices apply.
  const modelCost =
    model?.cost?.longContext && promptTokens >= model.cost.longContext.threshold
      ? model.cost.longContext
      : model?.cost;
  const regionMultiplier =
    (model?.id === 'grok-4.7' || model?.id === 'grok-4.6') &&
    options?.apiUrl &&
    URL.canParse(options.apiUrl) &&
    new URL(options.apiUrl).origin === 'https://us.api.x.ai'
      ? 1.1
      : 1;
  const catalogMultiplier = regionMultiplier * (options?.serviceTier === 'priority' ? 2 : 1);
  const inputCost = inputCostOverride ?? (modelCost && modelCost.input * catalogMultiplier);
  const outputCost =
    config.outputCost ?? config.cost ?? (modelCost && modelCost.output * catalogMultiplier);
  const cacheReadCost =
    config.cacheReadCost ??
    inputCostOverride ??
    (modelCost?.cache_read === undefined ? inputCost : modelCost.cache_read * catalogMultiplier);

  const billableCachedTokens = clampCachedTokens(cachedTokens, promptTokens);
  const uncachedPromptTokens = promptTokens - billableCachedTokens;
  if (
    (uncachedPromptTokens > 0 && inputCost === undefined) ||
    (billableCachedTokens > 0 && cacheReadCost === undefined) ||
    (billableOutputTokens > 0 && outputCost === undefined)
  ) {
    return undefined;
  }

  // Cached prompt tokens (prompt_tokens_details.cached_tokens) use the reduced
  // cache-read rate. When no cache rate is known, cacheReadCost falls back to the
  // full input rate so this formula preserves the undiscounted behavior.
  const inputCostTotal =
    (inputCost ?? 0) * uncachedPromptTokens + (cacheReadCost ?? 0) * billableCachedTokens;
  const outputCostTotal = (outputCost ?? 0) * billableOutputTokens;

  logger.debug(
    `XAI cost calculation for ${modelName}: ` +
      `promptTokens=${promptTokens}, completionTokens=${completionTokens}, ` +
      `reasoningTokens=${reasoningTokens || 'N/A'}, ` +
      `inputCost=${inputCostTotal}, outputCost=${outputCostTotal}`,
  );

  const total = inputCostTotal + outputCostTotal;
  return isNonNegativeFiniteNumber(total) ? total : undefined;
}

export function calculateXAIUsageCost(
  modelName: string,
  config: XAICostConfig & { passthrough?: object },
  { usage, service_tier }: { usage?: any; service_tier?: string | null },
  apiUrl: string,
  api: 'chat' | 'responses' = 'responses',
) {
  const reportedCost = hasXAICostOverrides(config) ? undefined : getXAICostInUsd(usage);
  return (
    reportedCost ??
    calculateXAICost(
      getXAIRequestModel(modelName, config),
      config,
      usage?.input_tokens ?? usage?.prompt_tokens,
      usage?.output_tokens ?? usage?.completion_tokens,
      usage?.output_tokens_details?.reasoning_tokens ??
        usage?.completion_tokens_details?.reasoning_tokens,
      usage?.input_tokens_details?.cached_tokens ?? usage?.prompt_tokens_details?.cached_tokens,
      {
        apiUrl,
        reasoningBilledSeparately: api === 'chat',
        serviceTier: service_tier === 'priority' ? 'priority' : undefined,
      },
    )
  );
}

export function getXAICostInUsd(usage?: { cost_in_usd_ticks?: number }): number | undefined {
  if (
    typeof usage?.cost_in_usd_ticks !== 'number' ||
    !Number.isFinite(usage.cost_in_usd_ticks) ||
    usage.cost_in_usd_ticks < 0
  ) {
    return undefined;
  }

  return usage.cost_in_usd_ticks / 1e10;
}

function hasXAICostOverrides(config?: XAICostConfig): boolean {
  return (
    config?.cost !== undefined ||
    config?.inputCost !== undefined ||
    config?.outputCost !== undefined ||
    config?.cacheReadCost !== undefined
  );
}

/** Keep the existing xai:<model> destination when switching protocols. */
export function getXAIChatApiUrl(config?: Pick<XAIConfig, 'apiHost' | 'apiBaseUrl' | 'region'>) {
  if (config?.apiHost) {
    return `https://${config.apiHost}/v1`;
  }
  return (
    config?.apiBaseUrl ??
    (config?.region ? `https://${config.region}.api.x.ai/v1` : 'https://api.x.ai/v1')
  );
}

export function isNativeXAIEndpoint(baseUrl: string) {
  const url = URL.parse(baseUrl);
  return (
    url?.protocol === 'https:' &&
    /^(?:[\w-]+\.)?api\.x\.ai$/.test(url.host) &&
    /^\/v1\/?$/.test(url.pathname) &&
    !url.search &&
    !url.hash
  );
}

export function normalizeXAIConfig(options: ProviderOptions['config']): Record<string, unknown> {
  const { config: nested, ...outer } = options ?? {};
  const config: Record<string, unknown> = { ...outer, ...nested };
  return {
    ...config,
    apiKeyEnvar: 'XAI_API_KEY',
    apiBaseUrl: getXAIChatApiUrl(config),
  };
}

export function getXAIRequestModel(modelName: string, config?: { passthrough?: object }): string {
  const model = (config?.passthrough as { model?: unknown } | undefined)?.model;
  return typeof model === 'string' ? model : modelName;
}

export function getXAIRequestSettings<T extends { passthrough?: object }>(
  modelName: string,
  providerConfig: T,
  context?: CallApiContextParams,
) {
  const promptConfig = context?.prompt?.config;
  const config = { ...providerConfig, ...promptConfig };
  return {
    config,
    model: getXAIRequestModel(modelName, config),
    scopes: [context?.test?.options, promptConfig, providerConfig],
  };
}

type XAIRequestSettings = ReturnType<typeof getXAIRequestSettings>;

export function getXAIOutputLimit(
  { model, config, scopes }: XAIRequestSettings,
  defaultLimit?: number,
) {
  if (usesXAIChatLimitAliases(model, config)) {
    return (
      getXAIRequestOption(
        ['max_output_tokens', 'max_completion_tokens', 'max_tokens'],
        ...scopes,
      ) ?? getOpenAIChatOutputLimitFromEnv()
    );
  }
  // Older models selected a single Chat limit based on reasoning support.
  const reasoning = GROK_REASONING_MODELS.includes(model);
  const primary = reasoning ? 'max_completion_tokens' : 'max_tokens';
  const fallback = reasoning ? 'max_tokens' : 'max_completion_tokens';
  return (
    getXAIRequestOption(['max_output_tokens', primary], ...scopes) ??
    getXAIRequestOption(fallback, ...scopes) ??
    (reasoning ? getOpenAICompletionTokenLimitFromEnv() : defaultLimit)
  );
}

export function getXAIReasoningOption({ model, scopes }: XAIRequestSettings) {
  return getXAIRequestOption(
    GROK_REASONING_EFFORT_MODELS.includes(model) ? ['reasoning', 'reasoning_effort'] : 'reasoning',
    ...scopes,
  ) as { effort?: unknown } | undefined;
}

function usesXAIChatLimitAliases(model: string, config: { passthrough?: object }): boolean {
  return (
    model === 'grok-4.7' ||
    GROK_BUILD_CHAT_MODELS.has(model) ||
    (getXAIRequestModel('', config) === model && GROK_REASONING_MODELS.includes(model))
  );
}

type XAIRequestOption =
  | 'reasoning'
  | 'reasoning_effort'
  | 'max_completion_tokens'
  | 'max_tokens'
  | 'max_output_tokens';

export function getXAIRequestOption(
  key: XAIRequestOption | readonly XAIRequestOption[],
  ...scopes: (object | undefined)[]
): unknown {
  const keys = typeof key === 'string' ? [key] : key;
  let passthroughReplaced = false;
  for (const [index, scope] of scopes.entries()) {
    const config = scope as Record<string, unknown> | undefined;
    const raw = passthroughReplaced
      ? undefined
      : (config?.passthrough as Record<string, unknown> | undefined);
    if (
      index === 0 &&
      raw &&
      keys.some((name) => Object.prototype.hasOwnProperty.call(raw, name)) &&
      keys.some((name) => config && Object.prototype.hasOwnProperty.call(config, name))
    ) {
      throw new XAIRequestConfigError(
        `xAI received ${keys.join('/')} in both test options and test passthrough; use one location`,
      );
    }
    if (config && Object.prototype.hasOwnProperty.call(config, 'passthrough')) {
      passthroughReplaced = true;
    }
    for (const source of [raw, config]) {
      if (!source) {
        continue;
      }
      const name = keys.find(
        (key) =>
          Object.prototype.hasOwnProperty.call(source, key) &&
          (keys.length === 1 || keys[0] === 'reasoning' || source[key] != null),
      );
      if (!name) {
        continue;
      }
      if (
        name === 'max_completion_tokens' &&
        keys.includes('max_tokens') &&
        source.max_tokens != null &&
        source.max_tokens !== source.max_completion_tokens
      ) {
        throw new XAIRequestConfigError(
          'xAI Grok 4.7 received conflicting max_tokens and max_completion_tokens; use one spelling',
        );
      }
      const value = source[name];
      return keys[0] === 'reasoning' && name === 'reasoning_effort' && value != null
        ? { effort: value }
        : value;
    }
  }
  return undefined;
}

class XAIProvider extends OpenAiChatCompletionProvider {
  protected get apiKey(): string | undefined {
    return this.config?.apiKey;
  }

  hasWebSearchCapability(): boolean {
    return (this.config as XAIConfig).search_parameters?.mode === 'on';
  }

  protected isReasoningModel(): boolean {
    return GROK_REASONING_MODELS.includes(this.modelName);
  }

  protected supportsReasoningEffort(): boolean {
    // Redirected legacy aliases still reject reasoning_effort under their old
    // request contract. Strip it for those aliases; users who want to tune
    // effort should target grok-4.3 directly.
    return GROK_REASONING_EFFORT_MODELS.includes(this.modelName);
  }

  protected supportsTemperature(): boolean {
    return true;
  }

  async getOpenAiBody(prompt: string, context?: any, callApiOptions?: any) {
    const settings = getXAIRequestSettings(this.modelName, this.config, context);
    const { config, model, scopes } = settings;
    if (!this.explicitChat && isNativeXAIEndpoint(this.getApiUrl())) {
      assertChatHasNoResponseHistory(config, 'xai');
    }
    const supportsEffort = GROK_REASONING_EFFORT_MODELS.includes(model);
    const scopedEffort =
      supportsEffort &&
      (model === 'grok-4.7' ||
        typeof config.passthrough?.model === 'string' ||
        getXAIRequestOption('reasoning', ...scopes) !== undefined);
    const configuredEffort = scopedEffort ? getXAIReasoningOption(settings)?.effort : undefined;
    const effort =
      model === 'grok-4.7'
        ? resolveGrok47ReasoningEffort(configuredEffort, context?.vars)
        : renderVarsInObject(configuredEffort, context?.vars);

    const result = await super.getOpenAiBody(prompt, context, callApiOptions);
    const { body } = result;
    assertXAIServiceTier(body.service_tier);
    if (scopedEffort) {
      delete body.reasoning;
      delete body.reasoning_effort;
      if (effort != null) {
        Object.assign(body, { reasoning_effort: effort });
      }
    }
    if (
      usesXAIChatLimitAliases(model, config) ||
      getXAIRequestOption('max_output_tokens', ...scopes) !== undefined
    ) {
      const limit = getXAIOutputLimit(settings);
      delete body.max_output_tokens;
      delete body.max_tokens;
      delete body.max_completion_tokens;
      if (limit !== undefined) {
        const key =
          GROK_REASONING_MODELS.includes(model) && !GROK_BUILD_CHAT_MODELS.has(model)
            ? 'max_completion_tokens'
            : 'max_tokens';
        Object.assign(body, { [key]: limit });
      }
    }

    omitUnsupportedXAISampling(model, body);
    validateXAIReasoningEffort(model, body.reasoning_effort, 'reasoning_effort');

    // Filter reasoning_effort for models that don't support it
    if (!supportsEffort && body.reasoning_effort) {
      delete body.reasoning_effort;
    }

    // Handle search parameters (Live Search)
    const searchParams = config.search_parameters;
    if (searchParams) {
      body.search_parameters = renderVarsInObject(searchParams, context?.vars);
    }

    // Note: xAI Agent Tools (web_search, x_search, code_execution, etc.) require
    // the Responses API endpoint. Use xai:responses:<model> for server-side tools;
    // this chat-completions provider keeps legacy search_parameters support.

    return result;
  }

  constructor(
    modelName: string,
    providerOptions: ProviderOptions,
    private readonly explicitChat: boolean,
  ) {
    super(modelName, {
      ...providerOptions,
      config: normalizeXAIConfig(providerOptions.config),
    });
  }

  id(): string {
    return this.explicitChat ? `xai:chat:${this.modelName}` : `xai:${this.modelName}`;
  }

  toString(): string {
    return `[xAI Provider ${this.modelName}]`;
  }

  toJSON() {
    return serializeProvider(this, this.explicitChat ? 'xai:chat' : 'xai', () => this.apiKey);
  }

  protected calculateResponseCost(
    data: OpenAiChatCompletionCostData,
    config: OpenAiCompletionOptions,
    cached: boolean,
  ): number | undefined {
    return cached
      ? 0
      : calculateXAIUsageCost(this.modelName, config, data, this.getApiUrl(), 'chat');
  }

  async callApi(prompt: string, context?: any, callApiOptions?: any): Promise<any> {
    try {
      const response = await super.callApi(prompt, context, callApiOptions);

      if (!response || response.error) {
        // Check if the error indicates an authentication issue
        if (
          response?.error &&
          (response.error.includes('502 Bad Gateway') ||
            response.error.includes('invalid API key') ||
            response.error.includes('authentication error'))
        ) {
          // Provide a more helpful error message for x.ai specific issues
          return preserveResponseHeadersObserverErrorResponse(response, {
            ...response,
            error: `x.ai API error: ${response.error}\n\nTip: Ensure your XAI_API_KEY environment variable is set correctly. You can get an API key from https://x.ai/`,
          });
        }
        return response;
      }

      return response;
    } catch (err) {
      if (isCallerAbortError(err, callApiOptions?.abortSignal)) {
        throwIfAborted(callApiOptions?.abortSignal);
      }
      if (err instanceof XAIRequestConfigError) {
        return { error: `xAI request error: ${err.message}` };
      }
      // Handle JSON parsing errors and other API errors
      const errorMessage = err instanceof Error ? err.message : String(err);

      // Check for common x.ai error patterns
      if (errorMessage.includes('Error parsing response') && errorMessage.includes('<html')) {
        // This is likely a 502 Bad Gateway or similar HTML error response
        return {
          error: `x.ai API error: Server returned an HTML error page instead of JSON. This often indicates an invalid API key or server issues.\n\nTip: Ensure your XAI_API_KEY environment variable is set correctly. You can get an API key from https://x.ai/`,
        };
      } else if (errorMessage.includes('502') || errorMessage.includes('Bad Gateway')) {
        return {
          error: `x.ai API error: 502 Bad Gateway - This often indicates an invalid API key.\n\nTip: Ensure your XAI_API_KEY environment variable is set correctly. You can get an API key from https://x.ai/`,
        };
      }

      // For other errors, pass them through with a helpful tip
      return {
        error: `x.ai API error: ${errorMessage}\n\nIf this persists, verify your API key at https://x.ai/`,
      };
    }
  }
}

export function createXAIProvider(
  providerPath: string,
  options: ProviderOptions = {},
): XAIProvider {
  const splits = providerPath.split(':');
  const explicitChat = splits[1] === 'chat';
  const modelName = splits.slice(explicitChat ? 2 : 1).join(':');
  invariant(modelName, 'Model name is required');
  return new XAIProvider(modelName, options, explicitChat);
}

function modelsWithCost(models: Omit<XAIModel, 'cost'>[], cost: XAIModelCost) {
  return models.map((model) => ({
    ...model,
    cost: { ...cost, ...(cost.longContext && { longContext: { ...cost.longContext } }) },
  }));
}
