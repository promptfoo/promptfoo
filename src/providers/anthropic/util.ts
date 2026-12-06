import { parseDataUrl } from '../../util/dataUrl';
import {
  calculateCost as calculateCostBase,
  convertOpenAiFunctionToAnthropic,
  type ModelCost,
  parseToolCallArguments,
  transformToolChoice,
} from '../shared';
import type Anthropic from '@anthropic-ai/sdk';

import type { TokenUsage } from '../../types/index';
import type { OpenAITool } from '../shared';
import type {
  AnthropicToolConfig,
  ClaudeEffort,
  WebFetchToolConfig,
  WebFetchToolConfig20260318,
  WebFetchToolConfigV2,
  WebSearchToolConfig,
  WebSearchToolConfig20260318,
} from './types';

export function formatLegacyCompletionPrompt(prompt: string): string {
  return `\n\nHuman: ${prompt} \n\nAssistant:`;
}

// Model definitions with cost information
export const ANTHROPIC_MODELS = [
  // Claude 5 models. These are pinned IDs, not `-latest` aliases.
  // Fast mode on Fable/Mythos 5.2 ($16/$80) is not encoded here; set `inputCost` and
  // `outputCost` to track it.
  ...modelsWithCost(['claude-fable-5-2', 'claude-mythos-5-2'], {
    input: 8 / 1e6, // $8 / MTok
    output: 40 / 1e6, // $40 / MTok
  }),
  ...modelsWithCost(
    ['claude-fable-5-1', 'claude-mythos-5-1', 'claude-fable-5', 'claude-mythos-5'],
    {
      input: 10 / 1e6, // $10 / MTok
      output: 50 / 1e6, // $50 / MTok
    },
  ),
  // Haiku 5.5 uses these rates through 100K input tokens; larger prompts are
  // priced in calculateAnthropicCost, including cached input in the threshold.
  ...modelsWithCost(['claude-haiku-5-5'], {
    input: 0.1 / 1e6,
    output: 0.5 / 1e6,
    longContext: { threshold: 100_000, input: 0.5 / 1e6, output: 2.5 / 1e6 },
  }),
  // Claude Opus 5.5 — 1M context billed at a flat rate. Fast mode ($8/$40, Claude API only)
  // is a separate research-preview rate that is intentionally not encoded here.
  ...modelsWithCost(['claude-opus-5-5'], {
    input: 4 / 1e6, // $4 / MTok
    output: 20 / 1e6, // $20 / MTok
  }),
  // Claude Opus 5 — the Opus-tier Claude 5 model. 1M context window (both the default
  // and the maximum) with the full low→max effort ladder, at the same list pricing as
  // Opus 4.8 ($5/$25), so it is a drop-in cost swap. The full 1M context bills at this
  // flat rate. Fast mode ($10/$50, Claude API only) is a separate research-preview rate
  // that is intentionally not encoded here; set an explicit `cost` to track it.
  ...modelsWithCost(['claude-opus-5'], {
    input: 5 / 1e6, // $5 / MTok
    output: 25 / 1e6, // $25 / MTok
  }),
  ...modelsWithCost(['claude-sonnet-5-5'], {
    input: 2 / 1e6, // $2 / MTok
    output: 10 / 1e6, // $10 / MTok
  }),
  // Claude Sonnet 5 — the most agentic Sonnet, with a 1M context window and effort
  // levels. The launch pricing ($2/$10) became permanent on August 10, 2026;
  // Anthropic canceled the previously announced September price increase. The full 1M
  // context bills at this flat rate — prompt size never changes the per-token price.
  ...modelsWithCost(['claude-sonnet-5'], {
    input: 2 / 1e6, // $2 / MTok
    output: 10 / 1e6, // $10 / MTok
  }),
  // Claude Mythos Preview (deprecated; retained for historical cost scoring)
  ...modelsWithCost(['claude-mythos-preview'], {
    input: 25 / 1e6, // $25 / MTok
    output: 125 / 1e6, // $125 / MTok
  }),
  // Claude 4.8 models
  // NOTE: Anthropic publishes a single dateless ID for Opus 4.8 — the documented
  // Claude API alias is the canonical ID itself (`claude-opus-4-8`), so there is no
  // separate `-latest` pointer to register.
  ...modelsWithCost(['claude-opus-4-8'], {
    input: 5 / 1e6, // $5 / MTok
    output: 25 / 1e6, // $25 / MTok
  }),
  // Claude 4.7 models
  // NOTE: Anthropic publishes a single dateless ID for Opus 4.7 — the Models API
  // returns 404 for `claude-opus-4-7-latest` and for dated snapshots such as
  // `claude-opus-4-7-20260416` (verified live 2026-07-17), so we intentionally only
  // register the canonical ID here. (Azure AI Foundry's dated Claude deployment
  // names are a separate namespace, priced in azure/defaults.ts.)
  ...modelsWithCost(['claude-opus-4-7'], {
    input: 5 / 1e6, // $5 / MTok
    output: 25 / 1e6, // $25 / MTok
  }),
  // Claude 4.6 IDs are dateless pinned snapshots. Anthropic does not publish separate
  // `-latest` pointers for them.
  ...modelsWithCost(['claude-sonnet-4-6'], {
    input: 3 / 1e6, // $3 / MTok
    output: 15 / 1e6, // $15 / MTok
  }),
  ...modelsWithCost(['claude-opus-4-6'], {
    input: 5 / 1e6, // $5 / MTok
    output: 25 / 1e6, // $25 / MTok
  }),
  ...modelsWithCost(['claude-opus-4-5', 'claude-opus-4-5-20251101'], {
    input: 5 / 1e6, // $5 / MTok
    output: 25 / 1e6, // $25 / MTok
  }),
  // Both are retired on the Anthropic API. The rates stay because Bedrock still serves
  // Opus 4.1, and cost attribution on historical evals needs them.
  ...modelsWithCost(
    ['claude-opus-4-1', 'claude-opus-4-1-20250805', 'claude-opus-4-20250514', 'claude-opus-4-0'],
    {
      input: 15 / 1e6, // $15 / MTok
      output: 75 / 1e6, // $75 / MTok
    },
  ),
  ...modelsWithCost(
    [
      'claude-sonnet-4-5',
      'claude-sonnet-4-5-20250929',
      // Not an Anthropic alias — the Models API 404s on it — but Vertex recognises it (see
      // VERTEX_CLAUDE_SONNET_4_5_MODELS in google/vertex.ts) and passes the name through to
      // calculateAnthropicCost, so dropping the row would silently blank Vertex costs.
      'claude-sonnet-4-5-latest',
      // Retired on the Anthropic API; still served by Bedrock in every region.
      'claude-sonnet-4-20250514',
      'claude-sonnet-4-0',
    ],
    {
      input: 3 / 1e6, // $3 / MTok
      output: 15 / 1e6, // $15 / MTok
    },
  ),
  ...modelsWithCost(['claude-haiku-4-5', 'claude-haiku-4-5-20251001'], {
    input: 1 / 1e6, // $1 / MTok
    output: 5 / 1e6, // $5 / MTok
  }),

  // NOTE: Claude 2.x models are deprecated and will be retired on July 21, 2025.
  ...modelsWithCost(['claude-2.0'], {
    input: 0.008 / 1000,
    output: 0.024 / 1000,
  }),
  ...modelsWithCost(['claude-2.1'], {
    input: 0.008 / 1000,
    output: 0.024 / 1000,
  }),
  ...modelsWithCost(['claude-3-haiku-20240307'], {
    input: 0.00025 / 1000,
    output: 0.00125 / 1000,
  }),
  ...modelsWithCost(['claude-3-opus-20240229'], {
    input: 0.015 / 1000,
    output: 0.075 / 1000,
  }),
  ...modelsWithCost(['claude-3-5-haiku-20241022'], {
    input: 0.8 / 1e6,
    output: 4 / 1e6,
  }),
  // Retired on the Anthropic API; still served by Bedrock (3.5 Sonnet in APAC, 3.7 Sonnet in
  // eu-west-2 and ap-south-1), so the rates stay for cost attribution there.
  ...modelsWithCost(
    ['claude-3-5-sonnet-20240620', 'claude-3-5-sonnet-20241022', 'claude-3-7-sonnet-20250219'],
    {
      input: 3 / 1e6,
      output: 15 / 1e6,
    },
  ),
];

// These aliases were previously accepted by promptfoo, but Anthropic does not publish them as
// first-party model IDs. Keep them out of ANTHROPIC_MODELS so they are not presented as current
// catalog entries or priced by default. They remain available for shorthand routing through
// compatible gateways, and their former rates provide the missing half of a partial explicit
// pricing override.
const ANTHROPIC_COMPATIBILITY_ALIAS_MODELS = [
  ...modelsWithCost(['claude-opus-4-6-latest', 'claude-opus-4-5-latest'], {
    input: 5 / 1e6,
    output: 25 / 1e6,
  }),
  ...modelsWithCost(['claude-sonnet-4-6-latest'], { input: 3 / 1e6, output: 15 / 1e6 }),
  ...modelsWithCost(['claude-haiku-4-5-latest'], { input: 1 / 1e6, output: 5 / 1e6 }),
  ...modelsWithCost(['claude-opus-4-latest'], { input: 15 / 1e6, output: 75 / 1e6 }),
  ...modelsWithCost(['claude-sonnet-4-latest'], { input: 3 / 1e6, output: 15 / 1e6 }),
];

export const ANTHROPIC_SHORTHAND_MODEL_IDS = new Set([
  ...ANTHROPIC_MODELS.map((model) => model.id),
  ...ANTHROPIC_COMPATIBILITY_ALIAS_MODELS.map((model) => model.id),
]);

// Model-ID matchers for each Claude family, across Anthropic, Bedrock (incl. the
// `us.`/`eu.`/`jp.`/`global.` inference-profile prefixes), Vertex, and Azure deployment
// names. The leading `(^|[^a-z0-9])` boundary and trailing lookahead guards keep a family
// from matching a longer neighbor (e.g. `claude-opus-4-80` is not Opus 4.8, and
// `claude-sonnet-5x` is not Sonnet 5) while still matching dated snapshots like
// `claude-opus-4-8-20260528`.
const CLAUDE_FABLE_MYTHOS_5_PATTERN = /(^|[^a-z0-9])claude-(?:fable|mythos)-5(?![a-z0-9])/i;
const CLAUDE_MYTHOS_PREVIEW_RE = /(^|[^a-z0-9])claude-mythos-preview(?![a-z0-9])/i;
const CLAUDE_FABLE_MYTHOS_51_PATTERN = /(^|[^a-z0-9])claude-(?:fable|mythos)-5-1(?![a-z0-9])/i;
const CLAUDE_FABLE_MYTHOS_52_PATTERN = /(^|[^a-z0-9])claude-(?:fable|mythos)-5-2(?![a-z0-9])/i;
const CLAUDE_HAIKU_55_PATTERN = /(^|[^a-z0-9])claude-haiku-5-5(?![a-z0-9])/i;
const CLAUDE_OPUS_55_PATTERN = /(^|[^a-z0-9])claude-opus-5-5(?![a-z0-9])/i;
// `claude-opus-5-5` must not read as Opus 5: a single-digit `-N` suffix is a point release, not
// a dated snapshot, so it is excluded while `claude-opus-5-20260801`-style suffixes still match.
const CLAUDE_OPUS_5_PATTERN = /(^|[^a-z0-9])claude-opus-5(?!-[0-9](?![0-9]))(?![a-z0-9])/i;
const CLAUDE_SONNET_55_PATTERN = /(^|[^a-z0-9])claude-sonnet-5-5(?![a-z0-9])/i;
// Like Opus 5: `claude-sonnet-5-5` is a point release, not a Sonnet 5 dated snapshot.
const CLAUDE_SONNET_5_PATTERN = /(^|[^a-z0-9])claude-sonnet-5(?!-[0-9](?![0-9]))(?![a-z0-9])/i;
const CLAUDE_OPUS_48_PATTERN = /(^|[^a-z0-9])claude-opus-4-8(?![0-9])/i;
const CLAUDE_OPUS_47_PATTERN = /(^|[^a-z0-9])claude-opus-4-7(?![0-9])/i;
// Anthropic deprecates non-default sampling controls on models released after Opus 4.6. Keep a
// forward-compatible fallback for Claude 5+ family names so providers do not send rejected
// parameters while waiting for a model-specific capability row. Generation numbers are capped at
// two digits so year/date suffixes on custom deployments are not mistaken for model generations.
// The family-name segment count is bounded: an unbounded `(?:-[a-z][a-z0-9]*)*` makes every
// `claude-` occurrence scan to end of input, which is quadratic on adversarial model IDs
// (`'-claude-a'.repeat(50000)` took ~28s). Real families use at most two segments
// (`claude-research-preview-5`), so five is generous headroom at O(1) work per candidate.
const CLAUDE_5_OR_LATER_PATTERN =
  /(^|[^a-z0-9])claude-[a-z][a-z0-9]*(?:-[a-z][a-z0-9]*){0,4}-(?:[5-9]|[1-9][0-9])(?![a-z0-9])/i;
// Opus/Sonnet 4.5 and 4.6, and Haiku 4.5 — regional premium only (no other deprecations).
const CLAUDE_4_5_AND_4_6_REGIONAL_PREMIUM_PATTERN =
  /(^|[^a-z0-9])claude-(?:opus|sonnet|haiku)-4-(?:5|6)(?![0-9])/i;

interface ClaudeModelFamily {
  /** Recognizes this family's IDs across every provider naming scheme. */
  match: RegExp;
  /** Model name used in the one-time deprecation warnings surfaced to users. */
  warningName?: string;
  /** Rejects `temperature`/`top_p`/`top_k` at the model level (the API returns 400). */
  samplingParamsDeprecated?: boolean;
  /** Thinking is always on; `thinking: { type: 'disabled' }` is rejected. */
  alwaysOnAdaptiveThinking?: boolean;
  /** Rejects forced tool use even with adaptive thinking (Fable/Mythos 5.1 and 5.2). */
  forcedToolChoiceUnsupported?: boolean;
  /**
   * Omitting `thinking` runs adaptive thinking rather than no thinking, so requests that never
   * set `thinking` still spend thinking tokens against `max_tokens`.
   */
  thinkingOnByDefault?: boolean;
  /**
   * The lowest thinking setting (`disabled`, or `between_tools` on models where it replaces
   * `disabled`) is only accepted at effort `high` or below — pairing it with `xhigh`/`max`
   * returns 400.
   */
  disabledThinkingEffortCapped?: boolean;
  /**
   * `thinking: { type: 'disabled' }` is rejected at every effort; the lowest setting is
   * `between_tools`, which turns off up-front thinking (Sonnet 5.5).
   */
  betweenToolsReplacesDisabledThinking?: boolean;
  /** 10% premium on Bedrock regional / Vertex regional+multi-region endpoints vs global. */
  regionalPremium?: boolean;
  /** Cache-read price as a fraction of the input rate, when it differs from the usual 0.1. */
  cacheReadMultiplier?: number;
}

/**
 * Single source of truth for Claude model capabilities. Adding a model is a new row here
 * (plus, if a provider branches on it by name, a thin `isClaude<Model>Model` accessor)
 * instead of editing several parallel OR-chains. Regional-premium coverage follows
 * Anthropic's "Claude 4.5 models and beyond" pricing (Sonnet 4.5, Haiku 4.5, Opus 4.5, and
 * every later model); Opus 4.1 and earlier retain base pricing on all endpoints.
 */
const CLAUDE_MODEL_FAMILIES: readonly ClaudeModelFamily[] = [
  {
    match: CLAUDE_HAIKU_55_PATTERN,
    warningName: 'Claude Haiku 5.5',
    samplingParamsDeprecated: true,
    thinkingOnByDefault: true,
    disabledThinkingEffortCapped: true,
    regionalPremium: true,
  },
  {
    match: CLAUDE_MYTHOS_PREVIEW_RE,
    warningName: 'Claude Mythos Preview',
    samplingParamsDeprecated: true,
    alwaysOnAdaptiveThinking: true,
  },
  // `CLAUDE_FABLE_MYTHOS_5_PATTERN` also matches the point releases, so each 5.x row must
  // precede it: the warning name and cache-read multiplier come from the first matching row.
  // Fable/Mythos 5.2 keep the 5.1 request rules (verified live): thinking can't be disabled,
  // sampling params and forced `tool_choice` return 400, and cache reads cost 0.025x input.
  {
    match: CLAUDE_FABLE_MYTHOS_52_PATTERN,
    warningName: 'Claude Fable 5.2 and Claude Mythos 5.2',
    samplingParamsDeprecated: true,
    alwaysOnAdaptiveThinking: true,
    forcedToolChoiceUnsupported: true,
    regionalPremium: true,
    cacheReadMultiplier: 0.025,
  },
  {
    match: CLAUDE_FABLE_MYTHOS_51_PATTERN,
    warningName: 'Claude Fable 5.1 and Claude Mythos 5.1',
    samplingParamsDeprecated: true,
    alwaysOnAdaptiveThinking: true,
    forcedToolChoiceUnsupported: true,
    regionalPremium: true,
    cacheReadMultiplier: 0.025,
  },
  {
    match: CLAUDE_FABLE_MYTHOS_5_PATTERN,
    warningName: 'Claude Fable 5 and Claude Mythos 5',
    samplingParamsDeprecated: true,
    alwaysOnAdaptiveThinking: true,
    regionalPremium: true,
  },
  // Opus 5.5 always thinks, like Fable/Mythos 5.1: `thinking: { type: 'disabled' }` and manual
  // budgets are rejected at every effort level, as are forced `tool_choice` values (verified
  // live). Unlike Opus 5, lowering `effort` is the only way to reduce thinking.
  {
    match: CLAUDE_OPUS_55_PATTERN,
    warningName: 'Claude Opus 5.5',
    samplingParamsDeprecated: true,
    alwaysOnAdaptiveThinking: true,
    forcedToolChoiceUnsupported: true,
    regionalPremium: true,
    cacheReadMultiplier: 0.05,
  },
  // Opus 5 thinks by default (omitting `thinking` runs adaptive, unlike Opus 4.7/4.8) and
  // still accepts `disabled`, but only at effort `high` or below.
  {
    match: CLAUDE_OPUS_5_PATTERN,
    warningName: 'Claude Opus 5',
    samplingParamsDeprecated: true,
    thinkingOnByDefault: true,
    disabledThinkingEffortCapped: true,
    regionalPremium: true,
  },
  // Sonnet 5.5 replaces disabled thinking with between_tools at effort high or below.
  {
    match: CLAUDE_SONNET_55_PATTERN,
    warningName: 'Claude Sonnet 5.5',
    cacheReadMultiplier: 0.05,
    samplingParamsDeprecated: true,
    thinkingOnByDefault: true,
    disabledThinkingEffortCapped: true,
    betweenToolsReplacesDisabledThinking: true,
    forcedToolChoiceUnsupported: true,
    regionalPremium: true,
  },
  // Sonnet 5, like Opus 5, thinks by default: a request that omits `thinking` still returns
  // thinking blocks and bills thinking tokens against `max_tokens` (verified live — an
  // omitted block returned `['thinking', 'text']` with `thinking_tokens: 59`). Opus 4.7/4.8
  // are the models where omitting it means no thinking at all.
  {
    match: CLAUDE_SONNET_5_PATTERN,
    warningName: 'Claude Sonnet 5',
    samplingParamsDeprecated: true,
    thinkingOnByDefault: true,
    regionalPremium: true,
  },
  // Opus 4.7 and 4.8 share behavior and warning wording.
  {
    match: CLAUDE_OPUS_48_PATTERN,
    warningName: 'Claude Opus 4.7 and 4.8',
    samplingParamsDeprecated: true,
    regionalPremium: true,
  },
  {
    match: CLAUDE_OPUS_47_PATTERN,
    warningName: 'Claude Opus 4.7 and 4.8',
    samplingParamsDeprecated: true,
    regionalPremium: true,
  },
  { match: CLAUDE_4_5_AND_4_6_REGIONAL_PREMIUM_PATTERN, regionalPremium: true },
];

/**
 * The boolean capability flags on ClaudeModelFamily, derived from the interface so that adding
 * a capability is a single edit there rather than a matching edit here.
 */
type ClaudeCapability = {
  [K in keyof ClaudeModelFamily]-?: NonNullable<ClaudeModelFamily[K]> extends boolean ? K : never;
}[keyof ClaudeModelFamily];

function hasClaudeCapability(modelId: string, capability: ClaudeCapability): boolean {
  return CLAUDE_MODEL_FAMILIES.some((family) => family[capability] && family.match.test(modelId));
}

/** Matches Claude Haiku 5.5 model IDs across hosting providers. */
export function isClaudeHaiku55Model(modelId: string): boolean {
  return CLAUDE_HAIKU_55_PATTERN.test(modelId);
}

/** Matches Claude Opus 5.5 model IDs. */
export function isClaudeOpus55Model(modelId: string): boolean {
  return CLAUDE_OPUS_55_PATTERN.test(modelId);
}

/** Matches Claude Opus 5 model IDs (not `claude-opus-4-5`, `-5-5`, or `-50`). */
export function isClaudeOpus5Model(modelId: string): boolean {
  return CLAUDE_OPUS_5_PATTERN.test(modelId);
}

/** Matches the Claude 5 Fable and Mythos model IDs, including point releases such as 5.2. */
export function isClaudeFableOrMythos5Model(modelId: string): boolean {
  return CLAUDE_FABLE_MYTHOS_5_PATTERN.test(modelId);
}

/** Matches Claude Sonnet 5.5 model IDs. */
export function isClaudeSonnet55Model(modelId: string): boolean {
  return CLAUDE_SONNET_55_PATTERN.test(modelId);
}

/** Matches Claude Sonnet 5 model IDs (not `claude-sonnet-4-5`, `-5-5`, or `-50`). */
export function isClaudeSonnet5Model(modelId: string): boolean {
  return CLAUDE_SONNET_5_PATTERN.test(modelId);
}

export function isForcedToolChoiceUnsupportedClaudeModel(modelId: string): boolean {
  return hasClaudeCapability(modelId, 'forcedToolChoiceUnsupported');
}

/**
 * Name for a model in user-facing deprecation warnings, or `undefined` when it is not a
 * recognized family (callers fall back to a generic phrase).
 */
export function getClaudeModelWarningName(modelId: string): string | undefined {
  return CLAUDE_MODEL_FAMILIES.find((family) => family.warningName && family.match.test(modelId))
    ?.warningName;
}

/**
 * Claude models that carry a 10% premium on Bedrock regional and Vertex regional/multi-region
 * endpoints (vs the global endpoint), per Anthropic's "Claude 4.5 models and beyond" pricing.
 */
export function isClaudeRegionalPremiumModel(modelId: string): boolean {
  return hasClaudeCapability(modelId, 'regionalPremium');
}

export function isAlwaysOnAdaptiveThinkingClaudeModel(modelId: string): boolean {
  return hasClaudeCapability(modelId, 'alwaysOnAdaptiveThinking');
}

/** True when `between_tools`, not `disabled`, is the model's lowest thinking setting. */
export function isBetweenToolsLowestThinkingClaudeModel(modelId: string): boolean {
  return hasClaudeCapability(modelId, 'betweenToolsReplacesDisabledThinking');
}

/**
 * True when omitting `thinking` still runs adaptive thinking (Claude Opus 5 / Sonnet 5). Callers use this
 * so that thinking-token headroom (e.g. the default `max_tokens`) reflects what the API will
 * actually do rather than assuming an absent `thinking` field means thinking is off.
 */
export function isThinkingOnByDefaultClaudeModel(modelId: string): boolean {
  return hasClaudeCapability(modelId, 'thinkingOnByDefault');
}

/**
 * Whether a request will spend output tokens on thinking, given the thinking config as
 * normalized by {@link normalizeClaudeThinkingConfig}. Thinking shares the `max_tokens`
 * budget with the answer, so providers size their default `max_tokens` off this — get it
 * wrong and responses truncate mid-answer.
 *
 * Note this is deliberately NOT the same question as "is thinking enabled". A model that
 * thinks by default consumes tokens without the request ever saying so, but must not be
 * treated as explicitly-enabled thinking: that would trigger the legacy extended-thinking
 * incompatibilities (forced `tool_choice` suppression, `top_p` clamping) which do not apply
 * to adaptive thinking. Callers that need that second question keep their own predicate.
 */
export function claudeThinkingConsumesTokens(
  modelId: string,
  resolvedThinking: { type?: string } | undefined | null,
): boolean {
  return (
    isAlwaysOnAdaptiveThinkingClaudeModel(modelId) ||
    resolvedThinking?.type === 'enabled' ||
    resolvedThinking?.type === 'adaptive' ||
    (resolvedThinking == null && isThinkingOnByDefaultClaudeModel(modelId))
  );
}

/**
 * True when the request cannot turn thinking off at this effort level. Claude Opus 5 only
 * accepts `disabled` at effort `high` or below, and Claude Sonnet 5.5 its `between_tools`
 * replacement, so either with `xhigh`/`max` is a 400. An unset effort uses the API default
 * (`high`), which is within the cap.
 */
export function isDisabledThinkingRejectedAtEffort(
  modelId: string,
  effort: ClaudeEffort | undefined | null,
): boolean {
  return (
    hasClaudeCapability(modelId, 'disabledThinkingEffortCapped') &&
    (effort === 'xhigh' || effort === 'max')
  );
}

/**
 * Whether a bare Anthropic model id has the shape of a Claude model.
 *
 * Used by the `anthropic:<model>` shorthand so a model released after this build still
 * resolves instead of being rejected at config load. Anthropic is the authority on which
 * ids exist and returns a clear `not_found_error` for one that does not, so gating the
 * shorthand on a local catalog only delays that answer to the next promptfoo release.
 *
 * The shape check is what keeps a genuine typo (`anthropic:sonnet-5`) failing at config
 * load with the usage message, rather than surfacing as a request-time 404.
 */
export function looksLikeClaudeModelId(modelId: string): boolean {
  return /^claude-[a-z0-9]/i.test(modelId);
}

/**
 * Raise `max_tokens` above a manual thinking budget.
 *
 * Anthropic rejects any request where `max_tokens <= thinking.budget_tokens` with
 * "`max_tokens` must be greater than `thinking.budget_tokens`" — thinking draws from the
 * same output budget as the answer, so a budget at or above the cap leaves no room to reply.
 * The rule is the API's, not a platform's, so every Claude route needs it: a user who sets
 * `thinking: { type: 'enabled', budget_tokens: 8000 }` and leaves `max_tokens` at the
 * provider default otherwise gets a 400 rather than a longer think.
 *
 * Headroom of 1024 above the budget matches what the Vertex path has always used. Callers
 * keep their own `max_tokens` defaults, which legitimately differ per platform; this only
 * enforces the floor.
 */
export function clampMaxTokensForThinkingBudget(
  maxTokens: number,
  thinking: { type?: string; budget_tokens?: number } | undefined,
): number {
  if (thinking?.type !== 'enabled' || !thinking.budget_tokens) {
    return maxTokens;
  }
  return maxTokens <= thinking.budget_tokens ? thinking.budget_tokens + 1024 : maxTokens;
}

export function normalizeAnthropicModelName(modelName: string): string {
  const normalized = modelName.replace(
    /^(?:(?:global|us|us-gov|eu|jp|au|in|ca)\.)?anthropic\./,
    '',
  );
  // Haiku 4.5 has a versioned ID on Bedrock Runtime and a short ID on Mantle.
  return normalized !== modelName && normalized === 'claude-haiku-4-5-20251001-v1:0'
    ? 'claude-haiku-4-5-20251001'
    : normalized;
}

/** Shared gateways may use opaque deployment aliases. Only match complete known model IDs. */
export function isKnownClaudeModelWithDeprecatedSampling(modelId: string): boolean {
  const canonical = normalizeAnthropicModelName(modelId)
    .replace(/-v\d+:\d+$/, '') // Bedrock revision
    .replace(/(?:[-@]\d{8}|-latest)$/, '') // dated snapshot or model alias
    .replace(/(\d)\.(\d)/, '$1-$2'); // OpenRouter uses dotted versions
  return CLAUDE_MODEL_FAMILIES.some(
    ({ match, samplingParamsDeprecated }) =>
      samplingParamsDeprecated && match.exec(canonical)?.[0] === canonical,
  );
}

/**
 * Claude Opus 4.7/4.8 and Claude 5+ models deprecate manual sampling controls at the model
 * level — `temperature`, `top_p`, and `top_k` return 400 `invalid_request_error` (including
 * promptfoo's built-in `temperature` default of 0). Shared by the Anthropic, Bedrock, Vertex,
 * and Azure providers. Known families use the capability table above; the generation fallback
 * keeps newly released Claude 5+ family names safe before their model-specific rows land.
 * Arbitrary deployment and inference-profile aliases cannot safely use the fallback.
 */
export function isSamplingParamsDeprecatedClaudeModel(
  modelId: string,
  options: { allowGenerationFallback?: boolean } = {},
): boolean {
  const isApplicationInferenceProfileArn =
    modelId.startsWith('arn:') && modelId.includes(':application-inference-profile/');

  return (
    hasClaudeCapability(modelId, 'samplingParamsDeprecated') ||
    (options.allowGenerationFallback !== false &&
      !isApplicationInferenceProfileArn &&
      CLAUDE_5_OR_LATER_PATTERN.test(modelId))
  );
}

/** Whether a Claude thinking config turns extended thinking on. */
export function isClaudeThinkingEnabled(thinking: { type?: string } | undefined): boolean {
  return thinking?.type === 'enabled' || thinking?.type === 'adaptive';
}

export interface ClaudeSamplingParams {
  temperature?: number;
  top_p?: number;
  top_k?: number;
}

/** Apply the sampling and tool-choice constraints for a Messages request. */
export function resolveClaudeMessageParams(
  config: ClaudeSamplingParams,
  options: {
    modelName: string;
    thinking?: { type: string };
    toolChoice?: unknown;
    samplingParamsDeprecated: boolean;
    defaultTemperature?: number;
  },
) {
  const { modelName, thinking, toolChoice, ...samplingOptions } = options;
  const { sampling, warnings } = resolveClaudeSamplingParams(config, {
    ...samplingOptions,
    thinkingEnabled:
      isAlwaysOnAdaptiveThinkingClaudeModel(modelName) || isClaudeThinkingEnabled(thinking),
  });
  const named = toolChoice as { type?: string; name?: string } | undefined;
  const choice =
    named?.type === 'function' && typeof named.name === 'string'
      ? { type: 'tool' as const, name: named.name }
      : (transformToolChoice(toolChoice, 'anthropic') as Anthropic.Messages.ToolChoice | undefined);
  const forced = choice?.type === 'any' || choice?.type === 'tool';
  // Earlier adaptive models accept forced choices. Manual thinking rules them out.
  const modelRejectsForced = isForcedToolChoiceUnsupportedClaudeModel(modelName);
  if (forced && (modelRejectsForced || thinking?.type === 'enabled')) {
    const name = getClaudeModelWarningName(modelName) ?? 'this Claude model';
    warnings.unshift(
      modelRejectsForced
        ? `tool_choice type '${choice.type}' (forced tool use) is not supported on ${name} and will be omitted. Use 'auto' or 'none' instead.`
        : `tool_choice type '${choice.type}' (forced tool use) is incompatible with extended thinking and will be omitted. Use 'auto' or remove tool_choice.`,
    );
    return { params: sampling, warnings };
  }
  return { params: { ...sampling, ...(choice && { tool_choice: choice }) }, warnings };
}

/**
 * The sampling controls Claude accepts for one request, shared by every provider that sends
 * Claude a Messages body (Anthropic, Vertex, Bedrock). Claude rejects `temperature` together
 * with `top_p`; with thinking on it rejects `temperature` and `top_k` and needs `top_p` of at
 * least 0.95; models that deprecate sampling reject all three. `defaultTemperature` fills in
 * only where a temperature is allowed. Returns what to send and a warning per dropped value.
 */
export function resolveClaudeSamplingParams(
  { temperature, top_p, top_k }: ClaudeSamplingParams,
  {
    thinkingEnabled,
    samplingParamsDeprecated,
    defaultTemperature,
  }: { thinkingEnabled: boolean; samplingParamsDeprecated: boolean; defaultTemperature?: number },
): { sampling: ClaudeSamplingParams; warnings: string[] } {
  // Callers already warn once per model about deprecated sampling controls.
  if (samplingParamsDeprecated) {
    return { sampling: {}, warnings: [] };
  }
  const warnings: string[] = [];
  if (thinkingEnabled) {
    if (top_k != null) {
      warnings.push(
        'top_k is incompatible with extended thinking and will be omitted. Remove top_k from your config or disable thinking.',
      );
    }
    if (temperature != null) {
      warnings.push(
        'temperature is incompatible with extended thinking and will be omitted. Remove temperature from your config or disable thinking.',
      );
    }
    if (top_p == null) {
      return { sampling: {}, warnings };
    }
    if (top_p < 0.95 || top_p > 1) {
      warnings.push(
        `top_p must be between 0.95 and 1.0 with extended thinking (got ${top_p}). Clamping to valid range.`,
      );
    }
    return { sampling: { top_p: Math.max(0.95, Math.min(1, top_p)) }, warnings };
  }
  if (top_p != null && temperature != null) {
    warnings.push(
      'temperature is incompatible with top_p on Claude and will be omitted. Remove one of these parameters.',
    );
  }
  const resolvedTemperature = top_p == null ? (temperature ?? defaultTemperature) : undefined;
  return {
    sampling: {
      ...(resolvedTemperature == null ? {} : { temperature: resolvedTemperature }),
      ...(top_p == null ? {} : { top_p }),
      ...(top_k == null ? {} : { top_k }),
    },
    warnings,
  };
}

/**
 * Normalize a Claude thinking config for models that deprecate manual
 * budget-based thinking: an `enabled` budget converts to adaptive thinking
 * (preserving `display`), and `disabled` is omitted on always-on adaptive
 * thinking models (Fable 5 / Mythos 5), which reject it. `disabled` is also
 * omitted on effort-capped models (Opus 5, Sonnet 5.5) when `effort` is high
 * enough that turning thinking off would 400, and otherwise becomes
 * `between_tools` on models that use it in place of `disabled` (Sonnet 5.5).
 * An explicit `between_tools` is omitted above that effort cap too.
 * The Anthropic, Bedrock InvokeModel/Converse, and Vertex paths all share this
 * transform; user-facing warnings stay at the call sites that surface them.
 */
export function normalizeClaudeThinkingConfig<
  T extends { type: string; display?: 'summarized' | 'omitted' | null },
>(
  modelId: string,
  thinking: T | undefined,
  effort: ClaudeEffort | null | undefined,
  options: { allowGenerationFallback?: boolean } = {},
):
  | T
  | { type: 'adaptive'; display?: 'summarized' | 'omitted' }
  | { type: 'between_tools' }
  | undefined {
  if (
    thinking?.type === 'enabled' &&
    (isSamplingParamsDeprecatedClaudeModel(modelId, options) ||
      isAlwaysOnAdaptiveThinkingClaudeModel(modelId))
  ) {
    return { type: 'adaptive', ...(thinking.display ? { display: thinking.display } : {}) };
  }
  if (thinking?.type === 'disabled') {
    if (
      isAlwaysOnAdaptiveThinkingClaudeModel(modelId) ||
      isDisabledThinkingRejectedAtEffort(modelId, effort)
    ) {
      return undefined;
    }
    if (isBetweenToolsLowestThinkingClaudeModel(modelId)) {
      return { type: 'between_tools' };
    }
  }
  if (
    thinking?.type === 'between_tools' &&
    isBetweenToolsLowestThinkingClaudeModel(modelId) &&
    isDisabledThinkingRejectedAtEffort(modelId, effort)
  ) {
    return undefined;
  }
  return thinking;
}

// Bedrock and Vertex bill Claude 4.5+ regional/geo endpoints at this premium over
// the global endpoint (see isClaudeRegionalPremiumModel).
export const CLAUDE_REGIONAL_ENDPOINT_PREMIUM = 1.1;
const CLAUDE_US_INFERENCE_GEO_MULTIPLIER = 1.1;
const CLAUDE_46_OR_LATER_MODEL_PATTERN =
  /^claude-(?:(?:opus|sonnet)-4-(?:6|7|8)(?:-|$)|(?:fable|mythos|opus|sonnet|haiku)-5(?:-|$))/;

/**
 * Mark a cost config for the Claude regional endpoint premium (see isClaudeRegionalPremiumModel),
 * unless the user supplied an explicit `cost`/`inputCost`/`outputCost` override. The premium is a
 * flat multiplier that calculateAnthropicCost applies to the *final* computed cost, so it composes
 * with provider-selected long-context and cache pricing rather than overriding either. Callers
 * decide whether the request is regional.
 */
export function applyClaudeRegionalPremium(modelName: string, config: any): any {
  if (
    !isClaudeRegionalPremiumModel(modelName) ||
    config.cost != null ||
    config.inputCost != null ||
    config.outputCost != null
  ) {
    return config;
  }
  return { ...config, regionalPremiumMultiplier: CLAUDE_REGIONAL_ENDPOINT_PREMIUM };
}

export function getFileReferences(
  block: Anthropic.Messages.ContentBlock,
): { type: string; file_id: string }[] {
  if (block.type === 'container_upload') {
    return [{ type: block.type, file_id: block.file_id }];
  }
  if (
    (block.type === 'code_execution_tool_result' ||
      block.type === 'bash_code_execution_tool_result') &&
    'content' in block.content
  ) {
    return block.content.content.map(({ type, file_id }) => ({ type, file_id }));
  }
  return [];
}

export function claudeTextFromBlocks(blocks: { type: string; text?: string }[]) {
  return blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
}

/** Parse completed answer text, preserving any unfinished tool turn in the formatted output. */
export function parseStructuredClaudeOutput(
  message: {
    content: { type: string; text?: string }[];
    finalText?: string;
    stop_reason: string | null;
  },
  fallbackOutput: string,
) {
  if (
    message.stop_reason === 'refusal' ||
    message.stop_reason === 'pause_turn' ||
    message.stop_reason === 'tool_use' ||
    message.content.some((block) => block.type === 'tool_use')
  ) {
    return fallbackOutput;
  }
  const text = message.finalText ?? claudeTextFromBlocks(message.content);
  return text ? JSON.parse(text) : fallbackOutput;
}

export function outputFromMessage(message: Anthropic.Messages.Message, showThinking: boolean) {
  const segments: string[] = [];
  let previousBlockWasText = false;
  for (const block of message.content) {
    if (block.type === 'text') {
      // Citation boundaries can split a sentence or table row across text blocks.
      if (previousBlockWasText) {
        segments[segments.length - 1] += block.text;
      } else {
        segments.push(block.text);
      }
      previousBlockWasText = true;
      continue;
    }
    previousBlockWasText = false;
    if (block.type === 'thinking' && showThinking && block.thinking.trim() !== '') {
      segments.push(`Thinking: ${block.thinking}\nSignature: ${block.signature}`);
    } else if (block.type === 'redacted_thinking' && showThinking) {
      segments.push(`Redacted Thinking: ${block.data}`);
    } else if (
      block.type === 'tool_use' ||
      (message.stop_reason === 'pause_turn' &&
        block.type !== 'thinking' &&
        block.type !== 'redacted_thinking')
    ) {
      segments.push(JSON.stringify(block));
    } else {
      // Keep generated files without including execution logs or encrypted payloads.
      for (const file of getFileReferences(block)) {
        segments.push(JSON.stringify(file));
      }
    }
    // Omit other completed server-tool blocks so they cannot obscure the answer.
  }
  return segments.filter((segment) => segment !== '').join('\n\n');
}

/**
 * Automatically extracts base64 data from data URLs for Anthropic image content.
 * This ensures compatibility with our universal data URL generation without requiring
 * users to modify their prompt templates with Nunjucks filters.
 */
function processAnthropicImageContent(content: any[]): any[] {
  return content.map((item) => {
    if (item.type === 'image' && item.source && item.source.type === 'base64') {
      // Check if the data field contains a data URL and parse it
      const parsed = parseDataUrl(item.source.data);
      if (parsed) {
        return {
          ...item,
          source: {
            ...item.source,
            media_type: item.source.media_type || parsed.mimeType,
            data: parsed.base64Data,
          },
        };
      }
    }
    return item;
  });
}

export function parseMessages(messages: string): {
  system?: Anthropic.TextBlockParam[];
  extractedMessages: Anthropic.MessageParam[];
  thinking?: Anthropic.ThinkingConfigParam;
} {
  let parsed;
  try {
    parsed = JSON.parse(messages);
  } catch {
    // Not JSON, parse as plain text below.
  }
  // Treat a JSON array as a conversation only when every entry is a message (or a thinking
  // config); any other array is prompt data and is sent verbatim below.
  if (
    Array.isArray(parsed) &&
    parsed.some((msg) => msg?.role) &&
    parsed.every((msg) => msg?.role || msg?.thinking)
  ) {
    const extractedMessages: Anthropic.MessageParam[] = [];
    const systemMessages = parsed.filter(
      (msg) => msg.role === 'system' || msg.role === 'developer',
    );
    for (const msg of parsed.filter((item) => item.role && !systemMessages.includes(item))) {
      if (msg.role === 'tool' || msg.tool_call_id != null) {
        if (typeof msg.tool_call_id !== 'string' || !msg.tool_call_id) {
          throw new Error('Tool result requires a tool_call_id');
        }
        const result: Anthropic.ToolResultBlockParam = {
          type: 'tool_result',
          tool_use_id: msg.tool_call_id,
          content: Array.isArray(msg.content)
            ? processAnthropicImageContent(msg.content)
            : typeof msg.content === 'string' || msg.content == null
              ? (msg.content ?? '')
              : JSON.stringify(msg.content),
        };
        const previous = extractedMessages[extractedMessages.length - 1];
        if (
          previous?.role === 'user' &&
          Array.isArray(previous.content) &&
          previous.content.length &&
          previous.content.every((block) => block.type === 'tool_result')
        ) {
          previous.content.push(result);
        } else {
          extractedMessages.push({ role: 'user', content: [result] });
        }
        continue;
      }
      const content: Anthropic.ContentBlockParam[] = Array.isArray(msg.content)
        ? processAnthropicImageContent(msg.content)
        : msg.content == null || (msg.tool_calls?.length && msg.content === '')
          ? []
          : [{ type: 'text', text: msg.content }];
      for (const call of msg.tool_calls ?? []) {
        if (
          typeof call?.id !== 'string' ||
          !call.id ||
          typeof call.function?.name !== 'string' ||
          !call.function.name
        ) {
          throw new Error('Tool call requires an id and function name');
        }
        content.push({
          type: 'tool_use',
          id: call.id,
          name: call.function.name,
          input: parseToolCallArguments(call.function.arguments),
        });
      }
      extractedMessages.push({ role: msg.role, content });
    }
    return {
      extractedMessages,
      system: systemMessages.length
        ? systemMessages.flatMap((msg) =>
            Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: msg.content }],
          )
        : undefined,
      thinking: parsed.find((msg) => msg.thinking)?.thinking,
    };
  }
  // Without role prefixes the prompt is a single user turn; keep its indentation and blank lines.
  if (!/^\s*(?:system|user|assistant|thinking):/m.test(messages)) {
    return { extractedMessages: [{ role: 'user', content: [{ type: 'text', text: messages }] }] };
  }
  const lines = messages
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line);
  let system: Anthropic.TextBlockParam[] | undefined;
  let thinking: Anthropic.ThinkingConfigParam | undefined;
  const extractedMessages: Anthropic.MessageParam[] = [];
  let currentRole: 'user' | 'assistant' | null = null;
  let currentContent: string[] = [];

  const pushMessage = () => {
    if (currentRole && currentContent.length > 0) {
      extractedMessages.push({
        role: currentRole,
        content: [{ type: 'text', text: currentContent.join('\n') }],
      });
      currentContent = [];
    }
  };

  for (const line of lines) {
    if (line.startsWith('system:')) {
      system = [{ type: 'text', text: line.slice(7).trim() }];
    } else if (line.startsWith('thinking:')) {
      try {
        thinking = JSON.parse(line.slice(9).trim());
      } catch {
        // Invalid thinking config, ignore
      }
    } else if (line.startsWith('user:') || line.startsWith('assistant:')) {
      pushMessage();
      currentRole = line.startsWith('user:') ? 'user' : 'assistant';
      currentContent.push(line.slice(line.indexOf(':') + 1).trim());
    } else if (currentRole) {
      currentContent.push(line);
    } else {
      // If no role is set, assume it's a user message
      currentRole = 'user';
      currentContent.push(line);
    }
  }

  pushMessage();

  if (extractedMessages.length === 0 && !system) {
    extractedMessages.push({
      role: 'user',
      content: [{ type: 'text', text: messages.trim() }],
    });
  }

  return { system, extractedMessages, thinking };
}

/**
 * Compute input cost with Anthropic cache pricing applied.
 * Anthropic docs: input_tokens is the non-cached portion; cache_read and cache_creation are additive.
 * Cache read rates come from the model family. Five-minute cache writes cost
 * 125% of the base input rate; one-hour writes cost 200%.
 */
export function calculateCacheInputCost(
  baseInputRate: number,
  uncachedInputTokens: number,
  cacheRead: number,
  cacheCreation: number,
  modelId = '',
  cacheCreation1h = 0,
): number {
  const cacheReadMultiplier =
    CLAUDE_MODEL_FAMILIES.find(
      (family) => family.cacheReadMultiplier !== undefined && family.match.test(modelId),
    )?.cacheReadMultiplier ?? 0.1;
  const oneHourCacheCreation = Math.min(Math.max(cacheCreation1h, 0), cacheCreation);
  const fiveMinuteCacheCreation = Math.max(cacheCreation - oneHourCacheCreation, 0);
  return (
    uncachedInputTokens * baseInputRate +
    cacheRead * baseInputRate * cacheReadMultiplier +
    fiveMinuteCacheCreation * baseInputRate * 1.25 +
    oneHourCacheCreation * baseInputRate * 2
  );
}

export function calculateAnthropicCost(
  modelName: string,
  config: any,
  promptTokens?: number,
  completionTokens?: number,
  cacheReadTokens?: number,
  cacheCreationTokens?: number,
  cacheCreation1hTokens?: number,
  reportedInferenceGeo?: string | null,
): number | undefined {
  const pricingModelName = normalizeAnthropicModelName(modelName);
  const hasExplicitPricing =
    config.cost != null || config.inputCost != null || config.outputCost != null;
  const registeredModel =
    ANTHROPIC_MODELS.find((model) => model.id === pricingModelName) ??
    (hasExplicitPricing
      ? ANTHROPIC_COMPATIBILITY_ALIAS_MODELS.find((model) => model.id === pricingModelName)
      : undefined);
  const totalInputTokens =
    (promptTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheCreationTokens ?? 0);
  const modelInfo =
    registeredModel?.cost.longContext &&
    totalInputTokens > registeredModel.cost.longContext.threshold
      ? { ...registeredModel, cost: registeredModel.cost.longContext }
      : registeredModel;
  // A model name that normalizeAnthropicModelName rewrote carries a Bedrock
  // prefix. Bare and geo-prefixed Bedrock IDs bill at the regional premium;
  // only the `global.` endpoint bills at base rate.
  const usesRegionalBedrockPricing =
    pricingModelName !== modelName && !modelName.startsWith('global.');
  const effectiveConfig = usesRegionalBedrockPricing
    ? applyClaudeRegionalPremium(modelName, config)
    : config;
  // Apply the regional endpoint premium (if any) as a flat multiplier on the final cost, so it
  // composes with long-context and cache pricing rather than overriding either.
  const regionalPremiumMultiplier: number = effectiveConfig.regionalPremiumMultiplier ?? 1;
  const inferenceGeo = reportedInferenceGeo ?? effectiveConfig?.extra_body?.inference_geo;
  const usesUsInferenceGeo =
    pricingModelName === modelName &&
    inferenceGeo === 'us' &&
    CLAUDE_46_OR_LATER_MODEL_PATTERN.test(pricingModelName) &&
    effectiveConfig.cost == null &&
    effectiveConfig.inputCost == null &&
    effectiveConfig.outputCost == null;
  const inferenceGeoMultiplier = usesUsInferenceGeo ? CLAUDE_US_INFERENCE_GEO_MULTIPLIER : 1;
  const withPricingMultipliers = (cost: number | undefined): number | undefined =>
    cost == null ? cost : cost * regionalPremiumMultiplier * inferenceGeoMultiplier;

  // An explicit flat `cost` (with no separate input/output rates) intentionally overrides
  // tier-specific and cache pricing, so it short-circuits straight to the base calculation.
  const usesFlatCost =
    effectiveConfig.cost != null &&
    effectiveConfig.inputCost == null &&
    effectiveConfig.outputCost == null;
  const cacheRead = cacheReadTokens ?? 0;
  const cacheCreation = cacheCreationTokens ?? 0;
  const cacheCreation1h = cacheCreation1hTokens ?? 0;

  // Haiku 5.5 tiers are selected above. Explicit input/output rates still take precedence,
  // and cache pricing is applied whenever cache tokens are present.
  // The `typeof` guards narrow `number | undefined` to `number`; `Number.isFinite` alone already
  // rejects `undefined` at runtime but does not narrow the type.
  if (
    !usesFlatCost &&
    modelInfo &&
    (cacheRead || cacheCreation) &&
    typeof promptTokens !== 'undefined' &&
    typeof completionTokens !== 'undefined' &&
    Number.isFinite(promptTokens) &&
    Number.isFinite(completionTokens)
  ) {
    const inputCost = effectiveConfig.inputCost ?? effectiveConfig.cost ?? modelInfo.cost.input;
    const outputCost = effectiveConfig.outputCost ?? effectiveConfig.cost ?? modelInfo.cost.output;
    return withPricingMultipliers(
      calculateCacheInputCost(
        inputCost,
        promptTokens,
        cacheRead,
        cacheCreation,
        pricingModelName,
        cacheCreation1h,
      ) +
        completionTokens * outputCost,
    );
  }

  return withPricingMultipliers(
    calculateCostBase(
      pricingModelName,
      effectiveConfig,
      promptTokens,
      completionTokens,
      modelInfo ? [modelInfo] : [],
    ),
  );
}

/**
 * Extract refusal details from the Anthropic stop_details field.
 * Returns a human-readable string if the response was refused, or undefined otherwise.
 */
export function getRefusalDetails(data: Anthropic.Messages.Message): string | undefined {
  if (data.stop_reason !== 'refusal' || !data.stop_details) {
    return undefined;
  }
  const details = data.stop_details;
  const parts: string[] = ['Content refused by Anthropic safety filters'];
  if (details.category) {
    parts.push(`category: ${details.category}`);
  }
  if (details.explanation) {
    parts.push(`explanation: ${details.explanation}`);
  }
  return parts.join(' — ');
}

/**
 * Coerce a token count that may arrive as a numeric string.
 *
 * Bedrock's InvokeModel responses have been observed serializing counts as strings, and
 * plain `?? 0` would make the sums below concatenate rather than add ("15" + 0 -> "150").
 */
function toTokenCount(value: unknown): number {
  const parsed = typeof value === 'string' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : 0;
}

export function getTokenUsage(data: any, cached: boolean): Partial<TokenUsage> {
  if (data.usage) {
    // Anthropic: total input = input_tokens + cache_read_input_tokens + cache_creation_input_tokens
    const cacheRead = toTokenCount(data.usage.cache_read_input_tokens);
    const cacheCreation = toTokenCount(data.usage.cache_creation_input_tokens);
    const allInputTokens = toTokenCount(data.usage.input_tokens) + cacheRead + cacheCreation;
    const total_tokens = allInputTokens + toTokenCount(data.usage.output_tokens);

    if (cached) {
      return { cached: total_tokens, total: total_tokens };
    } else {
      const usage: Partial<TokenUsage> = {
        total: total_tokens,
        prompt: allInputTokens,
        completion: toTokenCount(data.usage.output_tokens),
      };

      const thinkingTokens = data.usage.output_tokens_details?.thinking_tokens;
      const hasCacheDetails =
        data.usage.cache_read_input_tokens != null ||
        data.usage.cache_creation_input_tokens != null;

      if (thinkingTokens != null || hasCacheDetails) {
        usage.completionDetails = {
          ...(thinkingTokens != null && { reasoning: toTokenCount(thinkingTokens) }),
          // Cache *input* token counts go under completionDetails because Promptfoo's
          // TokenUsage contract has no input-details field.
          ...(hasCacheDetails && {
            cacheReadInputTokens: cacheRead,
            cacheCreationInputTokens: cacheCreation,
          }),
        };
      }

      return usage;
    }
  }
  return {};
}

// Fields forwarded to each server-tool version.
const WEB_FETCH_FIELDS = [
  'allowed_callers',
  'max_uses',
  'allowed_domains',
  'blocked_domains',
  'citations',
  'max_content_tokens',
  'cache_control',
  'defer_loading',
  'strict',
  'url_sources',
] as const satisfies readonly (keyof WebFetchToolConfig)[];

const WEB_FETCH_20260309_FIELDS = [
  ...WEB_FETCH_FIELDS,
  'use_cache',
] as const satisfies readonly (keyof WebFetchToolConfigV2)[];

const WEB_FETCH_20260318_FIELDS = [
  ...WEB_FETCH_20260309_FIELDS,
  'response_inclusion',
] as const satisfies readonly (keyof WebFetchToolConfig20260318)[];

const WEB_SEARCH_FIELDS = [
  'allowed_callers',
  'allowed_domains',
  'blocked_domains',
  'cache_control',
  'defer_loading',
  'max_uses',
  'strict',
  'user_location',
] as const satisfies readonly (keyof WebSearchToolConfig)[];

const WEB_SEARCH_20260318_FIELDS = [
  ...WEB_SEARCH_FIELDS,
  'response_inclusion',
] as const satisfies readonly (keyof WebSearchToolConfig20260318)[];

/** SDK fields on a server tool that its field list would drop without warning. */
type UnforwardedToolFields<Tool, Fields extends readonly string[]> = Exclude<
  keyof Tool,
  'name' | 'type' | Fields[number]
>;

// Fail type-checking if an SDK update adds a field these lists would silently drop.
type _ServerToolFieldsAreForwarded<T extends never> = T;
type _AllServerToolFieldsForwarded = _ServerToolFieldsAreForwarded<
  | UnforwardedToolFields<Anthropic.Messages.WebFetchTool20250910, typeof WEB_FETCH_FIELDS>
  | UnforwardedToolFields<Anthropic.Messages.WebFetchTool20260209, typeof WEB_FETCH_FIELDS>
  | UnforwardedToolFields<Anthropic.Messages.WebFetchTool20260309, typeof WEB_FETCH_20260309_FIELDS>
  | UnforwardedToolFields<Anthropic.Messages.WebFetchTool20260318, typeof WEB_FETCH_20260318_FIELDS>
  | UnforwardedToolFields<Anthropic.Messages.WebSearchTool20250305, typeof WEB_SEARCH_FIELDS>
  | UnforwardedToolFields<Anthropic.Messages.WebSearchTool20260209, typeof WEB_SEARCH_FIELDS>
  | UnforwardedToolFields<
      Anthropic.Messages.WebSearchTool20260318,
      typeof WEB_SEARCH_20260318_FIELDS
    >
>;

interface ServerToolSpec {
  /** Tool name the API expects; always overrides whatever `name` the user config carried. */
  name: 'web_fetch' | 'web_search';
  fields: readonly string[];
  /** Beta feature this tool version requires, if any. */
  betaFeature?: string;
}

/**
 * Anthropic server tools promptfoo rebuilds from config, keyed by tool `type`.
 *
 * A Map rather than an object literal so a config with a prototype-shaped `type`
 * (`constructor`, `toString`, `__proto__`, …) misses cleanly and falls through to
 * pass-through, instead of resolving to an Object.prototype member and throwing.
 */
const SERVER_TOOL_SPECS = new Map<string, ServerToolSpec>([
  [
    'web_fetch_20250910',
    { name: 'web_fetch', fields: WEB_FETCH_FIELDS, betaFeature: 'web-fetch-2025-09-10' },
  ],
  ['web_fetch_20260209', { name: 'web_fetch', fields: WEB_FETCH_FIELDS }],
  // use_cache arrived in 20260309; response_inclusion in 20260318.
  ['web_fetch_20260309', { name: 'web_fetch', fields: WEB_FETCH_20260309_FIELDS }],
  ['web_fetch_20260318', { name: 'web_fetch', fields: WEB_FETCH_20260318_FIELDS }],
  // Web search needs no beta header in the current SDK.
  ['web_search_20250305', { name: 'web_search', fields: WEB_SEARCH_FIELDS }],
  ['web_search_20260209', { name: 'web_search', fields: WEB_SEARCH_FIELDS }],
  ['web_search_20260318', { name: 'web_search', fields: WEB_SEARCH_20260318_FIELDS }],
]);

/**
 * Processes tools configuration to handle web fetch and web search tools
 */
export function processAnthropicTools(
  tools: (
    | Anthropic.Messages.ToolUnion
    | AnthropicToolConfig
    | OpenAITool
    | ({ type: 'function' } & OpenAITool['function'])
  )[] = [],
): {
  processedTools: Anthropic.Messages.ToolUnion[];
  requiredBetaFeatures: string[];
} {
  const processedTools: Anthropic.Messages.ToolUnion[] = [];
  const requiredBetaFeatures: string[] = [];

  const addRequiredBetaFeature = (feature: string) => {
    if (!requiredBetaFeatures.includes(feature)) {
      requiredBetaFeatures.push(feature);
    }
  };

  for (const declaration of tools) {
    // A list may mix OpenAI functions with Claude-native tools.
    const tool =
      declaration.type === 'function'
        ? convertOpenAiFunctionToAnthropic(
            'function' in declaration ? declaration.function : declaration,
          )
        : declaration;
    // Server tools are rebuilt from a spec so the SDK object carries only the fields we
    // support, in a stable order. Everything else (memory, standard Anthropic tools) is
    // passed through untouched.
    const toolType = 'type' in tool && typeof tool.type === 'string' ? tool.type : undefined;
    const spec = toolType === undefined ? undefined : SERVER_TOOL_SPECS.get(toolType);
    if (spec) {
      const source = tool as unknown as Record<string, unknown>;
      const built: Record<string, unknown> = { type: toolType, name: spec.name };
      for (const field of spec.fields) {
        const value = source[field];
        if (value !== undefined) {
          built[field] = value;
        }
      }
      processedTools.push(built as unknown as Anthropic.Messages.ToolUnion);
      if (spec.betaFeature) {
        addRequiredBetaFeature(spec.betaFeature);
      }
    } else {
      processedTools.push(tool as Anthropic.Messages.ToolUnion);
    }

    // Check if tool uses strict mode (structured outputs for tools)
    if ('strict' in tool && tool.strict === true) {
      addRequiredBetaFeature('structured-outputs-2025-11-13');
    }
  }

  return { processedTools, requiredBetaFeatures };
}

function modelsWithCost(ids: string[], cost: ModelCost) {
  return ids.map((id) => ({ id, cost: { ...cost } }));
}
