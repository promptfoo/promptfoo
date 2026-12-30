import { DECISION_MODELS } from './decisionModels';
import {
  GEMINI_4_LIVE_MODEL,
  GEMINI_4_LIVE_TRANSLATE_MODEL,
  GEMINI_LIVE_TRANSLATE_PREVIEW_MODEL,
} from './liveModels';
import { isGeminiTranscribe1 } from './transcription';
import { isVertexLlama4Model } from './vertexLlama';

/**
 * Interface for Google model cost with optional tiered pricing.
 * Tiered pricing applies when prompt tokens exceed a threshold.
 */
export interface GoogleModelCost {
  input: number;
  output: number;
  cacheRead?: number;
  cacheReadAudio?: number;
  audioInput?: number;
  audioOutput?: number;
  imageInput?: number;
  videoInputPerSecond?: number;
  videoOutput?: number;
  priorityMultiplier?: number;
  priorityCacheRead?: number;
  priorityCacheReadAudio?: number;
  priorityAudioInput?: number;
  flexMultiplier?: number;
  flexCacheRead?: number;
  flexCacheReadAudio?: number;
  flexAudioInput?: number;
}

export interface GoogleModelTieredCost {
  threshold: number;
  above: GoogleModelCost;
}

export interface GoogleModel {
  id: string;
  cost?: GoogleModelCost;
  tieredCost?: GoogleModelTieredCost;
  introductoryPricing?: { expiresAt: number; multiplier: number };
  /** Override pricing for Vertex AI when it differs from AI Studio. */
  vertexCost?: GoogleModelCost;
  /** Exact non-global Vertex pricing when it cannot be represented by a multiplier. */
  vertexRegionalCost?: GoogleModelCost;
  /** Multiplier for Vertex regional and multi-regional endpoints relative to global. */
  vertexRegionalPremium?: number;
}

// These Vertex Gemini IDs use the global endpoint by default. Their model pages list either
// global-only availability or global as the broadly available endpoint:
// https://docs.cloud.google.com/vertex-ai/generative-ai/docs/learn/locations#generative_ai_models
const VERTEX_GLOBAL_DEFAULT_MODELS = new Set([
  'gemini-4-carbon',
  'gemini-4-carbon-cyber-permissive',
  'gemini-4-neon',
  'gemini-4-neon-cyber-permissive',
  'gemini-robotics-er-2-preview',
  GEMINI_4_LIVE_TRANSLATE_MODEL,
  'gemini-4-argon',
  'gemini-4-argon-cyber-permissive',
  'gemini-4-hydrogen',
  'gemini-3.5-transcribe',
  'gemini-3.5-transcribe-live',
  'gemini-3.8-flash-tts',
  'gemini-3.8-flash-lite-tts',
  'gemini-3.8-flash',
  'gemini-3.8-flash-cyber',
  'gemini-3.7-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-flash-latest',
  'gemini-3.5-flash-lite',
  'gemini-3.1-pro-preview',
  'gemini-3.1-pro-preview-customtools',
  'gemini-3.1-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3-flash-preview',
]);

export function getVertexModelDefaultRegion(modelName: string): string | undefined {
  if (isGeminiTranscribe1(modelName)) {
    return 'us';
  }
  if (VERTEX_GLOBAL_DEFAULT_MODELS.has(modelName)) {
    return 'global';
  }
  if (isVertexLlama4Model(modelName)) {
    return 'us-east5';
  }
  return undefined;
}

export const GEMINI_FLASH_MODELS = [
  { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
  { id: 'gemini-3.7-flash', name: 'Gemini 3.7 Flash' },
  { id: 'gemini-3.6-flash', name: 'Gemini 3.6 Flash' },
  { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash-Lite' },
] as const;

export const GEMINI_4_MODELS = [
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
  { id: 'gemini-4-argon', name: 'Gemini 4 Argon' },
] as const;

// Gemini 4 models that accept the XHIGH thinking level. The others cap at HIGH.
export const GEMINI_4_XHIGH_MODELS = ['gemini-4-neon', 'gemini-4-hydrogen'] as const;

// Gemini models offered by `promptfoo redteam init`. All use the global Vertex endpoint.
const GEMINI_TARGET_MODELS = [...GEMINI_4_MODELS, ...GEMINI_FLASH_MODELS] as const;

export function getGeminiTargetModels(provider: string) {
  // AI Studio redirects Argon to Carbon. Vertex serves both independently.
  return GEMINI_TARGET_MODELS.filter(({ id }) => provider === 'vertex' || id !== 'gemini-4-argon');
}

export function getVertexApiHostForRegion(region: string): string {
  if (region === 'global') {
    return 'aiplatform.googleapis.com';
  }

  if (region === 'us' || region === 'eu') {
    return `aiplatform.${region}.rep.googleapis.com`;
  }

  return `${region}-aiplatform.googleapis.com`;
}

/** Validate provider-owned destinations before requesting credentials or attaching headers. */
export function getVertexGatewayUrl(value: string, kind: 'host' | 'baseUrl'): string {
  const input = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  const url = URL.parse(input);
  if (
    !url ||
    !/^https?:\/\/[^/]/i.test(input) ||
    /[?#\\\s]/.test(value) ||
    url.username ||
    url.password ||
    (kind === 'host' && (url.protocol !== 'https:' || url.pathname.replace(/\/+$/, ''))) ||
    (value.includes('://') && !/^https?:\/\//i.test(value))
  ) {
    throw new Error(
      'Invalid Vertex endpoint. Use apiHost for a hostname or apiBaseUrl for a gateway URL without credentials, query or fragment.',
    );
  }
  return url.href.replace(/\/+$/, '');
}

const GEMINI_4_NEON_COST = {
  input: 3 / 1e6,
  output: 15 / 1e6,
  cacheRead: 0.15 / 1e6,
  priorityMultiplier: 1.8,
  flexMultiplier: 0.5,
};

const GEMINI_4_ARGON_COST = {
  input: 4.0 / 1e6,
  output: 20.0 / 1e6,
  cacheRead: 0.2 / 1e6,
  priorityMultiplier: 1.8,
  flexMultiplier: 0.5,
};

const GEMINI_3_PRO_COST = { input: 2.0 / 1e6, output: 12.0 / 1e6, cacheRead: 0.2 / 1e6 };
const GEMINI_3_PRO_TIERED_COST = {
  threshold: 200_000,
  above: { input: 4.0 / 1e6, output: 18.0 / 1e6, cacheRead: 0.4 / 1e6 },
};

const GEMINI_2_5_PRO_COST = { input: 1.25 / 1e6, output: 10.0 / 1e6, cacheRead: 0.125 / 1e6 };
const GEMINI_2_5_PRO_TIERED_COST = {
  threshold: 200_000,
  above: { input: 2.5 / 1e6, output: 15.0 / 1e6, cacheRead: 0.25 / 1e6 },
};
const GEMINI_FLASH_INTRODUCTORY_PRICING = {
  expiresAt: Date.UTC(2027, 0, 1),
  multiplier: 0.5,
};
const GEMINI_3_5_FLASH_LITE_COST = {
  input: 0.3 / 1e6,
  output: 2.5 / 1e6,
  cacheRead: 0.03 / 1e6,
  priorityMultiplier: 1.8,
  flexMultiplier: 0.5,
};

/**
 * Google AI Studio model pricing used for current requests and saved-evaluation cost scoring.
 * Prices are per token (from Google AI pricing page, converted from per-million).
 *
 * Selected retired IDs remain here so historical results can still be scored. Membership in this
 * table does not imply that Google still serves the endpoint.
 *
 * Note: Vertex AI may have different pricing for some models.
 * @see https://ai.google.dev/gemini-api/docs/pricing
 * @see https://cloud.google.com/vertex-ai/generative-ai/pricing
 */
export const GOOGLE_MODELS: GoogleModel[] = [
  // Gemini 4 Carbon receives a 50% discount through 2026-11-30.
  {
    id: 'gemini-4-carbon',
    cost: GEMINI_4_ARGON_COST,
    introductoryPricing: { expiresAt: Date.UTC(2026, 11, 1), multiplier: 0.5 },
    vertexRegionalPremium: 1.1,
  },
  // Fairwind allowlisted Vertex model; the Carbon introductory discount does not apply.
  {
    id: 'gemini-4-carbon-cyber-permissive',
    vertexCost: GEMINI_4_ARGON_COST,
    vertexRegionalPremium: 1.1,
  },
  {
    id: 'gemini-4-neon',
    cost: GEMINI_4_NEON_COST,
    vertexRegionalPremium: 1.1,
  },
  {
    id: 'gemini-4-neon-cyber-permissive',
    vertexCost: GEMINI_4_NEON_COST,
    vertexRegionalPremium: 1.1,
  },
  // Gemini 4 Argon receives a 50% discount through 2026-11-30.
  {
    id: 'gemini-4-argon',
    cost: GEMINI_4_ARGON_COST,
    introductoryPricing: { expiresAt: Date.UTC(2026, 11, 1), multiplier: 0.5 },
    vertexRegionalPremium: 1.1,
  },
  // Fairwind allowlisted Vertex model; the Argon introductory discount does not apply.
  {
    id: 'gemini-4-argon-cyber-permissive',
    vertexCost: GEMINI_4_ARGON_COST,
    vertexRegionalPremium: 1.1,
  },
  {
    id: 'gemini-4-hydrogen',
    cost: {
      input: 1.5 / 1e6,
      output: 7.5 / 1e6,
      cacheRead: 0.075 / 1e6,
      priorityMultiplier: 1.8,
      flexMultiplier: 0.5,
    },
    vertexRegionalPremium: 1.1,
  },
  // Gemini Decisions bills only input tokens, including the questions.
  ...modelsWithCost([DECISION_MODELS.google], { input: 0.1 / 1e6, output: 0 }),
  {
    id: DECISION_MODELS.vertex,
    vertexCost: { input: 0.1 / 1e6, output: 0, priorityMultiplier: 1.8 },
    vertexRegionalPremium: 1.1,
  },

  // Fairwind allowlisted Vertex model; the Flash introductory discount does not apply.
  {
    id: 'gemini-3.8-flash-cyber',
    vertexCost: {
      input: 1.5 / 1e6,
      output: 7.5 / 1e6,
      cacheRead: 0.15 / 1e6,
      priorityMultiplier: 1.8,
      flexMultiplier: 0.5,
    },
    vertexRegionalPremium: 1.1,
  },

  // Gemini 3.8, 3.7, and 3.6 Flash receive a 50% discount through 2026-12-31.
  ...['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-flash-latest'].map(
    (id) => ({
      id,
      cost: {
        input: 1.5 / 1e6,
        output: 7.5 / 1e6,
        cacheRead: 0.15 / 1e6,
        priorityMultiplier: 1.8,
        flexMultiplier: 0.5,
      },
      introductoryPricing: GEMINI_FLASH_INTRODUCTORY_PRICING,
      vertexRegionalPremium: 1.1,
    }),
  ),

  ...[
    { id: 'gemini-3.8-flash-tts', audioOutput: 18 / 1e6 },
    { id: 'gemini-3.8-flash-lite-tts', audioOutput: 12 / 1e6 },
  ].map(({ id, audioOutput }) => ({
    id,
    cost: {
      input: 1 / 1e6,
      output: audioOutput,
      audioOutput,
      priorityMultiplier: 1.8,
      flexMultiplier: 0.5,
    },
    // Vertex publishes standard-tier TTS rates, with introductory credits applied below.
    vertexCost: { input: 1 / 1e6, output: audioOutput, audioOutput },
    introductoryPricing: GEMINI_FLASH_INTRODUCTORY_PRICING,
  })),

  // Gemini 3.5 models.
  {
    id: 'gemini-3.5-flash',
    cost: {
      input: 1.5 / 1e6,
      output: 9.0 / 1e6,
      cacheRead: 0.15 / 1e6,
      audioInput: 1.5 / 1e6,
      priorityMultiplier: 1.8,
      flexMultiplier: 0.5,
      flexCacheRead: 0.08 / 1e6,
    },
    vertexCost: {
      input: 1.5 / 1e6,
      output: 9.0 / 1e6,
      cacheRead: 0.15 / 1e6,
      audioInput: 1.5 / 1e6,
      priorityMultiplier: 1.8,
      flexMultiplier: 0.5,
      flexCacheRead: 0.075 / 1e6,
    },
    vertexRegionalCost: {
      input: 1.65 / 1e6,
      output: 9.9 / 1e6,
      cacheRead: 0.165 / 1e6,
      audioInput: 1.65 / 1e6,
      priorityMultiplier: 1.8,
      flexMultiplier: 0.5,
      flexCacheRead: 0.0825 / 1e6,
    },
    vertexRegionalPremium: 1.1,
  },
  ...['gemini-3.5-flash-lite', 'gemini-flash-lite-latest'].map((id) => ({
    id,
    cost: {
      ...GEMINI_3_5_FLASH_LITE_COST,
      priorityCacheRead: 0.05 / 1e6,
      flexCacheRead: 0.02 / 1e6,
    },
    vertexCost: GEMINI_3_5_FLASH_LITE_COST,
    vertexRegionalPremium: 1.1,
  })),
  // https://aistudio.google.com/docs/pricing#gemini-transcribe-1
  ...modelsWithCost(['gemini-transcribe-1'], {
    input: 1.25 / 1e6,
    audioInput: 1.25 / 1e6,
    output: 7.5 / 1e6,
  }),
  ...modelsWithCost(['gemini-3.5-transcribe'], {
    input: 2 / 1e6,
    audioInput: 2 / 1e6,
    output: 12 / 1e6,
  }),
  ...modelsWithCost(['gemini-omni-1.2-flash'], {
    input: 1.5 / 1e6,
    output: 9.0 / 1e6,
    audioInput: 1.5 / 1e6,
    videoOutput: 12.0 / 1e6,
  }),
  ...modelsWithCost(
    ['gemini-omni-flash-preview', 'gemini-omni-1.1-flash', 'gemini-omni-1.1-flash-preview'],
    {
      input: 1.5 / 1e6,
      output: 9.0 / 1e6,
      audioInput: 1.5 / 1e6,
      videoOutput: 17.5 / 1e6,
    },
  ),
  ...modelsWithCost([GEMINI_4_LIVE_TRANSLATE_MODEL, GEMINI_LIVE_TRANSLATE_PREVIEW_MODEL], {
    input: 3.5 / 1e6,
    output: 21.0 / 1e6,
    audioInput: 3.5 / 1e6,
    audioOutput: 21.0 / 1e6,
  }),

  // Gemini 3.1 models.
  ...['gemini-3.1-pro-preview', 'gemini-3.1-pro-preview-customtools', 'gemini-pro-latest'].map(
    (id) => ({
      id,
      cost: {
        ...GEMINI_3_PRO_COST,
        priorityMultiplier: 1.8,
        flexMultiplier: 0.5,
        flexCacheRead: GEMINI_3_PRO_COST.cacheRead,
      },
      tieredCost: {
        ...GEMINI_3_PRO_TIERED_COST,
        above: {
          ...GEMINI_3_PRO_TIERED_COST.above,
          priorityMultiplier: 1.8,
          flexMultiplier: 0.5,
          flexCacheRead: GEMINI_3_PRO_TIERED_COST.above.cacheRead,
        },
      },
    }),
  ),
  // gemini-3.1-flash-lite (GA) and its retired preview alias share Flash-Lite pricing. The preview
  // entry is retained for historical saved-evaluation cost scoring.
  ...['gemini-3.1-flash-lite', 'gemini-3.1-flash-lite-preview'].map((id) => ({
    id,
    cost: {
      input: 0.25 / 1e6,
      output: 1.5 / 1e6,
      cacheRead: 0.025 / 1e6,
      cacheReadAudio: 0.05 / 1e6,
      audioInput: 0.5 / 1e6,
      ...(id === 'gemini-3.1-flash-lite-preview'
        ? {}
        : {
            priorityMultiplier: 1.8,
            priorityAudioInput: 0.9 / 1e6,
            flexMultiplier: 0.5,
            flexAudioInput: 0.25 / 1e6,
          }),
    },
    ...(id === 'gemini-3.1-flash-lite-preview' ? {} : { vertexRegionalPremium: 1.1 }),
  })),
  ...modelsWithCost(
    [
      GEMINI_4_LIVE_MODEL,
      'gemini-3.8-live',
      'gemini-3.8-live-extended-thinking',
      'gemini-3.1-flash-live-preview',
    ],
    {
      input: 0.75 / 1e6,
      output: 4.5 / 1e6,
      audioInput: 3.0 / 1e6,
      audioOutput: 12.0 / 1e6,
      imageInput: 1.0 / 1e6,
      videoInputPerSecond: 0.000033333333333333335,
    },
  ),
  ...modelsWithCost(['gemini-transcribe-live-1'], {
    input: 2.5 / 1e6,
    audioInput: 2.5 / 1e6,
    output: 15 / 1e6,
  }),
  ...modelsWithCost(['gemini-3.5-transcribe-live'], {
    input: 3.5 / 1e6,
    output: 21 / 1e6,
  }),
  ...modelsWithCost(['gemini-live-2.5-flash-native-audio'], {
    input: 0.5 / 1e6,
    output: 2.0 / 1e6,
    audioInput: 3.0 / 1e6,
    audioOutput: 12.0 / 1e6,
    imageInput: 3.0 / 1e6,
  }),
  ...modelsWithCost(['gemini-3.1-flash-tts-preview'], {
    input: 1 / 1e6,
    output: 20 / 1e6,
    audioOutput: 20 / 1e6,
  }),
  ...modelsWithCost(['gemini-live-2.5-flash-preview-native-audio-09-2025'], {
    input: 0.3 / 1e6,
    output: 2.0 / 1e6,
    cacheRead: 0.075 / 1e6,
    audioInput: 3.0 / 1e6,
    audioOutput: 12.0 / 1e6,
  }),
  ...modelsWithCost(
    ['gemini-2.5-flash-native-audio-latest', 'gemini-2.5-flash-native-audio-preview-12-2025'],
    { input: 0.5 / 1e6, output: 2.0 / 1e6, audioInput: 3.0 / 1e6, audioOutput: 12.0 / 1e6 },
  ),
  ...modelsWithCost(['gemini-2.5-flash-native-audio-preview-09-2025'], {
    input: 0.3 / 1e6,
    output: 2.5 / 1e6,
    audioInput: 1.0 / 1e6,
  }),

  // Gemini 3.0 models (Preview)
  ...modelsWithCost(['gemini-3-flash-preview'], {
    input: 0.5 / 1e6,
    output: 3.0 / 1e6,
    cacheRead: 0.05 / 1e6,
    cacheReadAudio: 0.1 / 1e6,
    audioInput: 1.0 / 1e6,
    priorityMultiplier: 1.8,
    flexMultiplier: 0.5,
    flexCacheRead: 0.05 / 1e6,
    flexCacheReadAudio: 0.1 / 1e6,
  }),
  {
    id: 'gemini-3-pro-preview',
    cost: { ...GEMINI_3_PRO_COST, priorityMultiplier: 1.8 },
    tieredCost: {
      ...GEMINI_3_PRO_TIERED_COST,
      above: { ...GEMINI_3_PRO_TIERED_COST.above, priorityMultiplier: 1.8 },
    },
  },

  // Gemini 2.5 models
  ...['gemini-2.5-pro', 'gemini-2.5-computer-use-preview-10-2025'].map((id) => ({
    id,
    cost:
      id === 'gemini-2.5-computer-use-preview-10-2025'
        ? { input: 1.25 / 1e6, output: 10.0 / 1e6 }
        : GEMINI_2_5_PRO_COST,
    tieredCost:
      id === 'gemini-2.5-computer-use-preview-10-2025'
        ? { threshold: 200_000, above: { input: 2.5 / 1e6, output: 15.0 / 1e6 } }
        : GEMINI_2_5_PRO_TIERED_COST,
  })),
  ...modelsWithCost(['gemini-2.5-pro-preview-tts'], {
    input: 1 / 1e6,
    output: 20 / 1e6,
    audioOutput: 20 / 1e6,
  }),
  ...modelsWithCost(['gemini-2.5-flash-preview-tts'], {
    input: 0.5 / 1e6,
    output: 10 / 1e6,
    audioOutput: 10 / 1e6,
  }),
  ...modelsWithCost(['gemini-2.5-flash', 'gemini-2.5-flash-preview-04-17'], {
    input: 0.3 / 1e6,
    output: 2.5 / 1e6,
    cacheRead: 0.03 / 1e6,
    cacheReadAudio: 0.1 / 1e6,
    audioInput: 1.0 / 1e6,
  }),
  ...modelsWithCost(['gemini-2.5-flash-lite'], {
    input: 0.1 / 1e6,
    output: 0.4 / 1e6,
    cacheRead: 0.01 / 1e6,
    cacheReadAudio: 0.03 / 1e6,
    audioInput: 0.3 / 1e6,
  }),

  // Retired Gemini 2.0 models retained for historical saved-evaluation cost scoring.
  ...['gemini-2.0-flash', 'gemini-2.0-flash-001'].map((id) => ({
    id,
    cost: {
      input: 0.1 / 1e6,
      output: 0.4 / 1e6,
      cacheRead: 0.025 / 1e6,
      cacheReadAudio: 0.175 / 1e6,
      audioInput: 0.7 / 1e6,
    },
    vertexCost: {
      input: 0.15 / 1e6,
      output: 0.6 / 1e6,
      cacheRead: 0.0375 / 1e6,
      audioInput: 1.0 / 1e6,
    },
  })),
  ...modelsWithCost(['gemini-2.0-flash-lite', 'gemini-2.0-flash-lite-001'], {
    input: 0.075 / 1e6,
    output: 0.3 / 1e6,
    cacheRead: 0.01875 / 1e6,
    audioInput: 0.075 / 1e6,
  }),
  // Gemini 1.5 models
  {
    id: 'gemini-1.5-pro',
    cost: { input: 1.25 / 1e6, output: 5.0 / 1e6 },
    tieredCost: {
      threshold: 128_000,
      above: { input: 2.5 / 1e6, output: 10.0 / 1e6 },
    },
  },
  ...['gemini-1.5-pro-001', 'gemini-1.5-pro-002', 'gemini-1.5-pro-latest'].map((id) => ({
    id,
    cost: { input: 1.25 / 1e6, output: 5.0 / 1e6 },
    tieredCost: {
      threshold: 128_000,
      above: { input: 2.5 / 1e6, output: 10.0 / 1e6 },
    },
  })),
  ...['gemini-1.5-pro-preview-0409', 'gemini-1.5-pro-preview-0514'].map((id) => ({
    id,
    cost: { input: 1.25 / 1e6, output: 5.0 / 1e6 },
    tieredCost: {
      threshold: 128_000,
      above: { input: 2.5 / 1e6, output: 10.0 / 1e6 },
    },
  })),
  ...[
    'gemini-1.5-flash',
    'gemini-1.5-flash-001',
    'gemini-1.5-flash-002',
    'gemini-1.5-flash-latest',
    'gemini-1.5-flash-preview-0514',
  ].map((id) => ({
    id,
    cost: { input: 0.075 / 1e6, output: 0.3 / 1e6 },
    tieredCost: {
      threshold: 128_000,
      above: { input: 0.15 / 1e6, output: 0.6 / 1e6 },
    },
  })),
  ...['gemini-1.5-flash-8b', 'gemini-1.5-flash-8b-001', 'gemini-1.5-flash-8b-latest'].map((id) => ({
    id,
    cost: { input: 0.0375 / 1e6, output: 0.15 / 1e6 },
    tieredCost: {
      threshold: 128_000,
      above: { input: 0.075 / 1e6, output: 0.3 / 1e6 },
    },
  })),

  // Gemini 1.0 models
  ...modelsWithCost(
    [
      'gemini-1.0-pro',
      'gemini-1.0-pro-001',
      'gemini-1.0-pro-002',
      'gemini-1.0-pro-vision',
      'gemini-1.0-pro-vision-001',
    ],
    { input: 0.5 / 1e6, output: 1.5 / 1e6 },
  ),

  // Legacy aliases
  ...modelsWithCost(['gemini-pro'], { input: 0.5 / 1e6, output: 1.5 / 1e6 }),
  ...modelsWithCost(['gemini-pro-vision'], { input: 0.5 / 1e6, output: 1.5 / 1e6 }),

  // Gemini Robotics (1.5-preview is intentionally excluded as a shutdown model;
  // see the shutdown-models test in test/providers/google/util.test.ts). ER 1.6 remains
  // here for historical cost scoring until its announced August 31, 2026 shutdown.
  ...modelsWithCost(['gemini-robotics-er-1.6-preview'], {
    input: 1.0 / 1e6,
    output: 5.0 / 1e6,
    audioInput: 2.0 / 1e6,
  }),
  ...modelsWithCost(['gemini-robotics-er-2-preview'], {
    input: 2.0 / 1e6,
    output: 10.0 / 1e6,
    cacheRead: 0.2 / 1e6,
  }),
  ...modelsWithCost(['gemini-robotics-er-2-streaming-preview'], {
    input: 2.0 / 1e6,
    output: 10.0 / 1e6,
  }),

  // Gemini Embedding. Google's model page and changelog use `gemini-embedding-2-preview`, while its
  // lifecycle table uses `embedding-2-preview`. Retain both official preview IDs so existing configs
  // and saved results continue to receive historical cost estimates.
  ...modelsWithCost(['gemini-embedding-2', 'embedding-2-preview', 'gemini-embedding-2-preview'], {
    input: 0.2 / 1e6,
    output: 0,
  }),
  ...modelsWithCost(['gemini-embedding-001'], { input: 0.15 / 1e6, output: 0 }),

  // Models without pricing (no cost field) - legacy PaLM, Gemma, MedLM, etc.
  { id: 'aqa' },
  { id: 'chat-bison' },
  { id: 'chat-bison-32k' },
  { id: 'chat-bison-32k@001' },
  { id: 'chat-bison-32k@002' },
  { id: 'chat-bison@001' },
  { id: 'chat-bison@002' },
  { id: 'codechat-bison' },
  { id: 'codechat-bison-32k' },
  { id: 'codechat-bison-32k@001' },
  { id: 'codechat-bison-32k@002' },
  { id: 'codechat-bison@001' },
  { id: 'codechat-bison@002' },
  { id: 'gemini-ultra' },
  { id: 'gemma' },
  { id: 'gemma-4-31b-it' },
  { id: 'gemma-4-26b-a4b-it' },
  { id: 'codegemma' },
  { id: 'paligemma' },
  { id: 'medlm-medium' },
  { id: 'medlm-large' },
];

/**
 * List of chat model IDs for backwards compatibility.
 * Used for model validation in ai.studio.ts.
 */
export const CHAT_MODELS = GOOGLE_MODELS.map((m) => m.id);

function modelsWithCost(ids: string[], cost: GoogleModelCost) {
  return ids.map((id) => ({ id, cost: { ...cost } }));
}
