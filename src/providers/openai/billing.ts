import { getGemma4MantleRates, isBedrockGemma4Model } from '../bedrock/gemma';
import { getBedrockGovCloudTextRates } from '../bedrock/openaiGovCloudPricing';
import { BEDROCK_OPENAI_MANTLE_REGIONS, BEDROCK_ULTRAFAST_MODELS } from '../bedrock/openaiModels';
import { getOpenAiSearchToolType } from '../nativeSearch';
import { getGpt6Variant, isGpt6Model, normalizeGpt6DaybreakAlias } from './gpt6';
import {
  GPT_LONG_CONTEXT_THRESHOLD,
  getOpenAICacheReadInputTokens,
  getOpenAICacheWriteInputTokens,
  HEALTHCARE_BASE_MODELS,
  isAzureOpenAiEndpoint,
  isOpenAiFirstPartyApiUrl,
  normalizeOpenAiApiHost,
  OPENAI_BILLING_MODELS,
  OPENAI_DAYBREAK_ALIASES,
  OPENAI_GPT6_CYBER_MODELS,
} from './util';

import type { ProviderConfig } from '../shared';

type OpenAITextRates = {
  input: number;
  cachedInput?: number;
  cacheWriteInput?: number;
  output?: number;
};

type OpenAIModalRates = {
  input?: number;
  cachedInput?: number;
  output?: number;
};

type OpenAIModelRates = {
  text: OpenAITextRates;
  audio?: OpenAIModalRates;
  image?: OpenAIModalRates;
};

export type OpenAIProcessingTier =
  | 'standard'
  | 'batch'
  | 'flex'
  | 'fast'
  | 'priority'
  | 'ultrafast';

export type OpenAIBillingUsage = {
  totalInputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  cacheWrite12hInputTokens: number;
  cachedTextInputTokens: number;
  cachedAudioInputTokens: number;
  cachedImageInputTokens: number;
  textInputTokens: number;
  audioInputTokens: number;
  imageInputTokens: number;
  totalOutputTokens: number;
  textOutputTokens: number;
  audioOutputTokens: number;
  imageOutputTokens: number;
};

const GPT_6_3_ASTRA_MODELS = new Set(['gpt-6.3-astra', 'gpt-6.3-astra-healthcare']);
const GPT_6_2_MODELS = new Set(['gpt-6.2-astra', 'gpt-6.2-sol']);
const BACKGROUND_WINDOW_MODELS = new Set([
  'gpt-6.3-astra',
  ...GPT_6_2_MODELS,
  'gpt-6.1-terra',
  'gpt-6-luna',
]);
// OpenAI's Ultrafast promotion ends at midnight Pacific on March 1, 2027.
const GPT_6_2_ULTRAFAST_LIST_PRICE_START = Date.parse('2027-03-01T08:00:00Z') / 1000;
const PER_MILLION = 1 / 1_000_000;

function perMillion(value: number): number {
  return value * PER_MILLION;
}

type RateGroup<T> = {
  models: readonly string[];
  rates: T;
};

function buildRateTable<T>(groups: RateGroup<T>[]): Record<string, T> {
  const table: Record<string, T> = {};
  for (const { models, rates } of groups) {
    for (const modelName of models) {
      table[modelName] = rates;
    }
  }
  return table;
}

const STANDARD_CACHED_INPUT_RATES = buildRateTable<number>([
  { models: OPENAI_GPT6_CYBER_MODELS, rates: perMillion(2) },
  { models: ['gpt-6.2-astra', ...GPT_6_3_ASTRA_MODELS], rates: perMillion(0.4) },
  { models: ['gpt-6-astra'], rates: perMillion(1) },
  { models: ['gpt-6-sol'], rates: perMillion(0.2) },
  { models: ['gpt-6.1-sol', 'gpt-6.2-sol'], rates: perMillion(0.1) },
  { models: ['gpt-6.1-terra'], rates: perMillion(0.05) },
  { models: ['gpt-6-luna'], rates: perMillion(0.01) },
  { models: ['gpt-5.6', 'gpt-5.6-sol'], rates: perMillion(0.4) },
  { models: ['gpt-5.6-terra'], rates: perMillion(0.2) },
  { models: ['gpt-5.6-luna'], rates: perMillion(0.02) },
  { models: ['chat-latest'], rates: perMillion(0.5) },
  { models: ['gpt-5.5', 'gpt-5.5-2026-04-23'], rates: perMillion(0.5) },
  { models: ['gpt-5.4', 'gpt-5.4-2026-03-05'], rates: perMillion(0.25) },
  { models: ['gpt-5.4-mini', 'gpt-5.4-mini-2026-03-17'], rates: perMillion(0.075) },
  { models: ['gpt-5.4-nano', 'gpt-5.4-nano-2026-03-17'], rates: perMillion(0.02) },
  {
    models: ['gpt-5.2', 'gpt-5.2-2025-12-11', 'gpt-5.2-chat-latest', 'gpt-5.2-codex'],
    rates: perMillion(0.175),
  },
  {
    models: [
      'gpt-5.1',
      'gpt-5.1-2025-11-13',
      'gpt-5.1-chat-latest',
      'gpt-5.1-codex',
      'gpt-5.1-codex-max',
    ],
    rates: perMillion(0.125),
  },
  { models: ['gpt-5.1-codex-mini'], rates: perMillion(0.025) },
  {
    models: ['gpt-5', 'gpt-5-2025-08-07', 'gpt-5-chat', 'gpt-5-chat-latest', 'gpt-5-codex'],
    rates: perMillion(0.125),
  },
  {
    models: ['gpt-5-search-api', 'gpt-5-search-api-2025-10-14'],
    rates: perMillion(0.125),
  },
  { models: ['gpt-5-mini', 'gpt-5-mini-2025-08-07'], rates: perMillion(0.025) },
  { models: ['gpt-5-nano', 'gpt-5-nano-2025-08-07'], rates: perMillion(0.005) },
  { models: ['gpt-4.1', 'gpt-4.1-2025-04-14'], rates: perMillion(0.5) },
  { models: ['gpt-4.1-mini', 'gpt-4.1-mini-2025-04-14'], rates: perMillion(0.1) },
  { models: ['gpt-4.1-nano', 'gpt-4.1-nano-2025-04-14'], rates: perMillion(0.025) },
  { models: ['gpt-4o', 'gpt-4o-2024-08-06', 'gpt-4o-2024-11-20'], rates: perMillion(1.25) },
  { models: ['gpt-5.3-chat-latest', 'gpt-5.3-codex'], rates: perMillion(0.175) },
  { models: ['gpt-4o-mini', 'gpt-4o-mini-2024-07-18'], rates: perMillion(0.075) },
  { models: ['gpt-5-codex-mini'], rates: perMillion(0.05) },
  {
    models: ['o1', 'o1-2024-12-17', 'o1-preview', 'o1-preview-2024-09-12'],
    rates: perMillion(7.5),
  },
  { models: ['o3', 'o3-2025-04-16'], rates: perMillion(0.5) },
  { models: ['o4-mini', 'o4-mini-2025-04-16'], rates: perMillion(0.275) },
  { models: ['o3-mini', 'o3-mini-2025-01-31'], rates: perMillion(0.55) },
  { models: ['o1-mini', 'o1-mini-2024-09-12'], rates: perMillion(0.55) },
  { models: ['o3-deep-research', 'o3-deep-research-2025-06-26'], rates: perMillion(2.5) },
  {
    models: ['o4-mini-deep-research', 'o4-mini-deep-research-2025-06-26'],
    rates: perMillion(0.5),
  },
]);

const FINE_TUNED_TEXT_RATES = buildRateTable<OpenAITextRates>([
  {
    models: ['ft:babbage-002'],
    rates: { input: perMillion(1.6), output: perMillion(1.6) },
  },
  {
    models: ['ft:davinci-002'],
    rates: { input: perMillion(12), output: perMillion(12) },
  },
  {
    models: [
      'ft:gpt-3.5-turbo',
      'ft:gpt-3.5-turbo-0125',
      'ft:gpt-3.5-turbo-0613',
      'ft:gpt-3.5-turbo-1106',
    ],
    rates: { input: perMillion(3), output: perMillion(6) },
  },
  {
    models: ['ft:gpt-4-0613'],
    rates: { input: perMillion(30), output: perMillion(60) },
  },
  {
    models: ['ft:gpt-4.1', 'ft:gpt-4.1-2025-04-14'],
    rates: { input: perMillion(3), cachedInput: perMillion(0.75), output: perMillion(12) },
  },
  {
    models: ['ft:gpt-4.1-mini', 'ft:gpt-4.1-mini-2025-04-14'],
    rates: { input: perMillion(0.8), cachedInput: perMillion(0.2), output: perMillion(3.2) },
  },
  {
    models: ['ft:gpt-4.1-nano', 'ft:gpt-4.1-nano-2025-04-14'],
    rates: { input: perMillion(0.2), cachedInput: perMillion(0.05), output: perMillion(0.8) },
  },
  {
    models: ['ft:gpt-4o', 'ft:gpt-4o-2024-08-06'],
    rates: { input: perMillion(3.75), cachedInput: perMillion(1.875), output: perMillion(15) },
  },
  {
    models: ['ft:gpt-4o-2024-11-20'],
    rates: { input: perMillion(3.75), output: perMillion(15) },
  },
  {
    models: ['ft:gpt-4o-mini', 'ft:gpt-4o-mini-2024-07-18'],
    rates: { input: perMillion(0.3), cachedInput: perMillion(0.15), output: perMillion(1.2) },
  },
  {
    models: ['ft:o4-mini', 'ft:o4-mini-2025-04-16'],
    rates: { input: perMillion(4), cachedInput: perMillion(1), output: perMillion(16) },
  },
]);

const FINE_TUNED_BATCH_OVERRIDES = buildRateTable<OpenAITextRates>([
  {
    models: ['ft:babbage-002'],
    rates: { input: perMillion(0.8), output: perMillion(0.9) },
  },
  {
    models: ['ft:gpt-4.1', 'ft:gpt-4.1-2025-04-14'],
    rates: { input: perMillion(1.5), cachedInput: perMillion(0.5), output: perMillion(6) },
  },
  {
    models: ['ft:gpt-4o', 'ft:gpt-4o-2024-08-06'],
    rates: { input: perMillion(2.225), cachedInput: perMillion(0.9), output: perMillion(12.5) },
  },
]);

const LONG_CONTEXT_CACHED_INPUT_RATES = buildRateTable<number>([
  { models: OPENAI_GPT6_CYBER_MODELS, rates: perMillion(4) },
  { models: ['gpt-6.2-astra', ...GPT_6_3_ASTRA_MODELS], rates: perMillion(0.8) },
  { models: ['gpt-6-astra'], rates: perMillion(2) },
  { models: ['gpt-6-sol'], rates: perMillion(0.4) },
  { models: ['gpt-6.1-sol', 'gpt-6.2-sol'], rates: perMillion(0.2) },
  { models: ['gpt-6.1-terra'], rates: perMillion(0.1) },
  { models: ['gpt-6-luna'], rates: perMillion(0.02) },
  { models: ['gpt-5.6', 'gpt-5.6-sol'], rates: perMillion(0.8) },
  { models: ['gpt-5.6-terra'], rates: perMillion(0.4) },
  { models: ['gpt-5.6-luna'], rates: perMillion(0.04) },
  { models: ['gpt-5.5', 'gpt-5.5-2026-04-23'], rates: perMillion(1) },
  { models: ['gpt-5.4', 'gpt-5.4-2026-03-05'], rates: perMillion(0.5) },
]);

const FLEX_SUPPORTED_TEXT_MODELS = new Set([
  'gpt-6-astra',
  'gpt-6-sol',
  'gpt-6.1-sol',
  'gpt-6.1-terra',
  'gpt-6-luna',
  'gpt-5.6',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gpt-5.5',
  'gpt-5.5-2026-04-23',
  'gpt-5.5-pro',
  'gpt-5.5-pro-2026-04-23',
  'gpt-5.4',
  'gpt-5.4-2026-03-05',
  'gpt-5.4-mini',
  'gpt-5.4-mini-2026-03-17',
  'gpt-5.4-nano',
  'gpt-5.4-nano-2026-03-17',
  'gpt-5.4-pro',
  'gpt-5.4-pro-2026-03-05',
  'gpt-5.2',
  'gpt-5.2-2025-12-11',
  'gpt-5.2-chat-latest',
  'gpt-5.2-codex',
  'gpt-5.1',
  'gpt-5.1-2025-11-13',
  'gpt-5.1-chat-latest',
  'gpt-5',
  'gpt-5-2025-08-07',
  'gpt-5-chat',
  'gpt-5-chat-latest',
  'gpt-5-mini',
  'gpt-5-mini-2025-08-07',
  'gpt-5-nano',
  'gpt-5-nano-2025-08-07',
  'o3',
  'o3-2025-04-16',
  'o4-mini',
  'o4-mini-2025-04-16',
]);

const FAST_TEXT_RATES = buildRateTable<OpenAITextRates>([
  {
    models: ['gpt-6.2-astra', ...GPT_6_3_ASTRA_MODELS],
    rates: {
      input: perMillion(16),
      cachedInput: perMillion(0.8),
      cacheWriteInput: perMillion(20),
      output: perMillion(80),
    },
  },
  {
    models: ['gpt-6-astra'],
    rates: {
      input: perMillion(20),
      cachedInput: perMillion(2),
      cacheWriteInput: perMillion(25),
      output: perMillion(100),
    },
  },
  {
    models: ['gpt-6-sol'],
    rates: {
      input: perMillion(4),
      cachedInput: perMillion(0.4),
      cacheWriteInput: perMillion(5),
      output: perMillion(20),
    },
  },
  {
    models: ['gpt-6.1-sol', 'gpt-6.2-sol'],
    rates: {
      input: perMillion(4),
      cachedInput: perMillion(0.2),
      cacheWriteInput: perMillion(5),
      output: perMillion(20),
    },
  },
  {
    models: ['gpt-6.1-terra'],
    rates: {
      input: perMillion(2),
      cachedInput: perMillion(0.1),
      cacheWriteInput: perMillion(2.5),
      output: perMillion(10),
    },
  },
  {
    models: ['gpt-6-luna'],
    rates: {
      input: perMillion(0.2),
      cachedInput: perMillion(0.02),
      cacheWriteInput: perMillion(0.25),
      output: perMillion(1),
    },
  },
  {
    models: ['gpt-5.6', 'gpt-5.6-sol'],
    rates: {
      input: perMillion(8),
      cachedInput: perMillion(0.8),
      cacheWriteInput: perMillion(10),
      output: perMillion(40),
    },
  },
  {
    models: ['gpt-5.6-terra'],
    rates: {
      input: perMillion(4),
      cachedInput: perMillion(0.4),
      cacheWriteInput: perMillion(5),
      output: perMillion(24),
    },
  },
  {
    models: ['gpt-5.6-luna'],
    rates: {
      input: perMillion(0.4),
      cachedInput: perMillion(0.04),
      cacheWriteInput: perMillion(0.5),
      output: perMillion(2.4),
    },
  },
  {
    models: ['gpt-5.5', 'gpt-5.5-2026-04-23'],
    rates: { input: perMillion(12.5), cachedInput: perMillion(1.25), output: perMillion(75) },
  },
  {
    models: ['gpt-5.4', 'gpt-5.4-2026-03-05'],
    rates: { input: perMillion(5), cachedInput: perMillion(0.5), output: perMillion(30) },
  },
  {
    models: ['gpt-5.4-mini', 'gpt-5.4-mini-2026-03-17'],
    rates: { input: perMillion(1.5), cachedInput: perMillion(0.15), output: perMillion(9) },
  },
  {
    models: ['gpt-5.2', 'gpt-5.2-2025-12-11', 'gpt-5.2-chat-latest', 'gpt-5.2-codex'],
    rates: { input: perMillion(3.5), cachedInput: perMillion(0.35), output: perMillion(28) },
  },
  {
    models: ['gpt-5.1', 'gpt-5.1-2025-11-13', 'gpt-5.1-chat-latest'],
    rates: { input: perMillion(2.5), cachedInput: perMillion(0.25), output: perMillion(20) },
  },
  {
    models: ['gpt-5', 'gpt-5-2025-08-07', 'gpt-5-chat', 'gpt-5-chat-latest'],
    rates: { input: perMillion(2.5), cachedInput: perMillion(0.25), output: perMillion(20) },
  },
  {
    models: ['gpt-5-mini', 'gpt-5-mini-2025-08-07'],
    rates: { input: perMillion(0.45), cachedInput: perMillion(0.045), output: perMillion(3.6) },
  },
  {
    models: ['gpt-4.1', 'gpt-4.1-2025-04-14'],
    rates: { input: perMillion(3.5), cachedInput: perMillion(0.875), output: perMillion(14) },
  },
  {
    models: ['gpt-4.1-mini', 'gpt-4.1-mini-2025-04-14'],
    rates: { input: perMillion(0.7), cachedInput: perMillion(0.175), output: perMillion(2.8) },
  },
  {
    models: ['gpt-4.1-nano', 'gpt-4.1-nano-2025-04-14'],
    rates: { input: perMillion(0.2), cachedInput: perMillion(0.05), output: perMillion(0.8) },
  },
  {
    models: ['gpt-4o', 'gpt-4o-2024-08-06', 'gpt-4o-2024-11-20'],
    rates: { input: perMillion(4.25), cachedInput: perMillion(2.125), output: perMillion(17) },
  },
  {
    models: ['gpt-4o-2024-05-13'],
    rates: { input: perMillion(8.75), output: perMillion(26.25) },
  },
  {
    models: ['gpt-4o-mini', 'gpt-4o-mini-2024-07-18'],
    rates: { input: perMillion(0.25), cachedInput: perMillion(0.125), output: perMillion(1) },
  },
  {
    models: ['o3', 'o3-2025-04-16'],
    rates: { input: perMillion(3.5), cachedInput: perMillion(0.875), output: perMillion(14) },
  },
  {
    models: ['o4-mini', 'o4-mini-2025-04-16'],
    rates: { input: perMillion(2), cachedInput: perMillion(0.5), output: perMillion(8) },
  },
]);

const IMAGE_MODEL_RATES = buildRateTable<OpenAIModelRates>([
  {
    models: [
      'gpt-image-2',
      'gpt-image-2-2026-04-21',
      'gpt-image-2.5-sunburst',
      'gpt-image-2.5-sunburst-2026-09-08',
      'gpt-image-2.5-flare',
      'gpt-image-2.5-flare-2026-09-08',
      'gpt-image-2.6-sunburst',
      'gpt-image-2.6-flare',
    ],
    rates: {
      text: { input: perMillion(5), cachedInput: perMillion(1.25) },
      image: {
        input: perMillion(8),
        cachedInput: perMillion(2),
        output: perMillion(30),
      },
    },
  },
  {
    models: ['gpt-image-1.5', 'gpt-image-1.5-2025-12-16', 'chatgpt-image-latest'],
    rates: {
      text: {
        input: perMillion(5),
        cachedInput: perMillion(1.25),
        output: perMillion(10),
      },
      image: {
        input: perMillion(8),
        cachedInput: perMillion(2),
        output: perMillion(32),
      },
    },
  },
  {
    models: ['gpt-image-1'],
    rates: {
      text: { input: perMillion(5), cachedInput: perMillion(1.25) },
      image: {
        input: perMillion(10),
        cachedInput: perMillion(2.5),
        output: perMillion(40),
      },
    },
  },
  {
    models: ['gpt-image-1-mini'],
    rates: {
      text: { input: perMillion(2), cachedInput: perMillion(0.2) },
      image: {
        input: perMillion(2.5),
        cachedInput: perMillion(0.25),
        output: perMillion(8),
      },
    },
  },
]);

const REALTIME_MODAL_RATES = buildRateTable<OpenAIModelRates>([
  {
    models: ['gpt-realtime', 'gpt-realtime-2025-08-28', 'gpt-realtime-1.5'],
    rates: {
      text: { input: perMillion(4), cachedInput: perMillion(0.4), output: perMillion(16) },
      audio: {
        input: perMillion(32),
        cachedInput: perMillion(0.4),
        output: perMillion(64),
      },
      image: {
        input: perMillion(5),
        cachedInput: perMillion(0.5),
      },
    },
  },
  {
    models: ['gpt-realtime-2'],
    rates: {
      text: { input: perMillion(4), cachedInput: perMillion(0.4), output: perMillion(24) },
      audio: {
        input: perMillion(32),
        cachedInput: perMillion(0.4),
        output: perMillion(64),
      },
      image: {
        input: perMillion(5),
        cachedInput: perMillion(0.5),
      },
    },
  },
  {
    models: ['gpt-realtime-2.1'],
    rates: {
      text: { input: perMillion(4), cachedInput: perMillion(0.4), output: perMillion(24) },
      audio: {
        input: perMillion(32),
        cachedInput: perMillion(0.4),
        output: perMillion(64),
      },
      image: {
        input: perMillion(5),
        cachedInput: perMillion(0.5),
      },
    },
  },
  {
    models: [
      'gpt-4o-realtime-preview',
      'gpt-4o-realtime-preview-2024-12-17',
      'gpt-4o-realtime-preview-2025-06-03',
    ],
    rates: {
      text: { input: perMillion(5), cachedInput: perMillion(2.5), output: perMillion(20) },
      audio: {
        input: perMillion(40),
        cachedInput: perMillion(2.5),
        output: perMillion(80),
      },
    },
  },
  {
    models: ['gpt-4o-mini-realtime-preview', 'gpt-4o-mini-realtime-preview-2024-12-17'],
    rates: {
      text: { input: perMillion(0.6), cachedInput: perMillion(0.3), output: perMillion(2.4) },
      audio: {
        input: perMillion(10),
        cachedInput: perMillion(0.3),
        output: perMillion(20),
      },
    },
  },
  {
    models: ['gpt-4o-realtime-preview-2024-10-01'],
    rates: {
      text: { input: perMillion(5), cachedInput: perMillion(2.5), output: perMillion(20) },
      audio: {
        input: perMillion(100),
        cachedInput: perMillion(2.5),
        output: perMillion(200),
      },
    },
  },
  {
    models: ['gpt-realtime-mini', 'gpt-realtime-mini-2025-12-15'],
    rates: {
      text: { input: perMillion(0.6), cachedInput: perMillion(0.06), output: perMillion(2.4) },
      audio: {
        input: perMillion(10),
        cachedInput: perMillion(0.3),
        output: perMillion(20),
      },
      image: {
        input: perMillion(0.8),
        cachedInput: perMillion(0.08),
      },
    },
  },
  {
    models: ['gpt-realtime-2.1-mini'],
    rates: {
      text: { input: perMillion(0.6), cachedInput: perMillion(0.06), output: perMillion(2.4) },
      audio: {
        input: perMillion(10),
        cachedInput: perMillion(0.3),
        output: perMillion(20),
      },
      image: {
        input: perMillion(0.8),
        cachedInput: perMillion(0.08),
      },
    },
  },
]);

const EMBEDDING_RATES = buildRateTable<OpenAITextRates>([
  {
    models: ['text-embedding-3-small'],
    rates: { input: perMillion(0.02) },
  },
  {
    models: ['text-embedding-3-large'],
    rates: { input: perMillion(0.13) },
  },
  {
    models: ['text-embedding-ada-002'],
    rates: { input: perMillion(0.1) },
  },
]);

const TEXT_MODELS_BY_ID = new Map(OPENAI_BILLING_MODELS.map((model) => [model.id, model]));

const GPT_5_6_MODELS = new Set(['gpt-5.6', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']);
const BEDROCK_MANTLE_TEXT_RATES = buildRateTable<OpenAITextRates>([
  {
    models: ['gpt-5.6', 'gpt-5.6-sol'],
    rates: {
      input: perMillion(4.4),
      cachedInput: perMillion(0.44),
      cacheWriteInput: perMillion(5.5),
      output: perMillion(22),
    },
  },
  {
    models: ['gpt-5.6-terra'],
    rates: {
      input: perMillion(2.2),
      cachedInput: perMillion(0.22),
      cacheWriteInput: perMillion(2.75),
      output: perMillion(13.2),
    },
  },
  {
    models: ['gpt-5.6-luna'],
    rates: {
      input: perMillion(0.22),
      cachedInput: perMillion(0.022),
      cacheWriteInput: perMillion(0.275),
      output: perMillion(1.32),
    },
  },
  {
    models: ['grok-4.3'],
    rates: {
      input: perMillion(1.25),
      cachedInput: perMillion(0.2),
      output: perMillion(2.5),
    },
  },
]);
// Standard In-Region rates, including the 30-minute cache write.
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-56-cyber.html
const BEDROCK_CYBER_RATES = new Map<string, OpenAITextRates>([
  [
    'us-east-2',
    {
      input: perMillion(13.75),
      cachedInput: perMillion(1.375),
      cacheWriteInput: perMillion(17.1875),
      output: perMillion(82.5),
    },
  ],
  [
    'us-gov-east-1',
    {
      input: perMillion(16.875),
      cachedInput: perMillion(1.6875),
      cacheWriteInput: perMillion(21.09375),
      output: perMillion(101.25),
    },
  ],
]);
const CACHE_WRITE_MODELS = new Set([
  ...OPENAI_GPT6_CYBER_MODELS,
  ...GPT_6_3_ASTRA_MODELS,
  ...GPT_6_2_MODELS,
  'gpt-6-astra',
  'gpt-6-sol',
  'gpt-6.1-sol',
  'gpt-6.1-terra',
  'gpt-6-luna',
  'gpt-5.6',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
]);
const OPENAI_REGIONAL_PROCESSING_MODEL =
  /^(?:gpt-5\.[456]|gpt-6-(?:astra|sol|luna)|gpt-6\.1-(?:sol|terra)|gpt-6\.2-(?:astra|sol)|gpt-6\.3-astra)(?:-|$)/;
const OPENAI_REGIONAL_PROCESSING_MULTIPLIER = 1.1;
// FedRAMP applies the same 10% uplift to successful requests for supported models.
const OPENAI_REGIONAL_PROCESSING_HOSTNAMES = new Set([
  'us.api.openai.com',
  'eu.api.openai.com',
  'gov.api.openai.com',
]);
const BEDROCK_GOVCLOUD_REGION = /^us-gov-(?:east|west)-1$/;

type OpenAIBillingConfig = ProviderConfig & {
  apiHost?: string;
  apiBaseUrl?: string;
  region?: string;
};

type OpenAIBillingOptions = {
  serviceTier?: string | null;
  completionWindow?: string;
  /** Response creation time in Unix seconds. */
  createdAt?: number;
  cachedResponse?: boolean;
  apiUrl?: string;
  regionalProcessing?: boolean;
  provider?: string;
  region?: string;
  bedrockProfile?: string;
};

export function getBedrockBillingEndpoint(
  hostname: string | undefined,
): { service: 'mantle' | 'runtime'; region: string } | null {
  // Public, FIPS, and PrivateLink service hostnames all identify the actual request region.
  const match =
    /^(?:[a-z0-9-]+\.)?bedrock-(mantle|runtime)(?:-fips)?\.([a-z0-9-]+)(?:\.vpce)?\.(?:api\.aws|amazonaws\.com(?:\.cn)?)$/.exec(
      hostname?.replace(/\.+$/, '') ?? '',
    );
  return match && { service: match[1] === 'mantle' ? 'mantle' : 'runtime', region: match[2] };
}

/** System inference profile IDs and ARNs identify both the model and its billing geography. */
export function getBedrockGptInferenceProfile(modelId: string, region?: string) {
  const match =
    /^(?:arn:(aws|aws-us-gov):bedrock:([a-z0-9-]+):\d{12}:inference-profile\/)?(us|global|us-gov|in)\.openai\.(gpt-\d[^/]*)$/.exec(
      normalizeGpt6DaybreakAlias(modelId),
    );
  if (!match) {
    return null;
  }
  const [, partition, arnRegion, scope, model] = match;
  const billingRegion = region || arnRegion;
  const gov = scope === 'us-gov';
  if (
    (arnRegion && arnRegion !== billingRegion) ||
    (partition && (partition === 'aws-us-gov') !== gov) ||
    (billingRegion && billingRegion.startsWith('us-gov-') !== gov)
  ) {
    return null;
  }
  return { scope, model, region: billingRegion };
}

function applyOpenAIProcessingRates(
  modelName: string,
  modelRates: OpenAIModelRates,
  config: OpenAIBillingConfig,
  options: OpenAIBillingOptions,
): OpenAIModelRates {
  const regional =
    OPENAI_REGIONAL_PROCESSING_MODEL.test(modelName) &&
    (options.regionalProcessing || usesOpenAIRegionalProcessing(config, options.apiUrl));
  let multiplier = regional ? OPENAI_REGIONAL_PROCESSING_MULTIPLIER : 1;
  // Discounted background windows apply to eligible first-party Standard requests.
  if (
    (options.completionWindow === '2h' || options.completionWindow === '8h') &&
    BACKGROUND_WINDOW_MODELS.has(modelName) &&
    [undefined, null, 'default', 'standard'].includes(options.serviceTier) &&
    (options.provider === undefined || options.provider === 'openai') &&
    isOpenAiFirstPartyApiUrl(
      options.apiUrl ?? (config.apiHost ? `https://${config.apiHost}` : config.apiBaseUrl),
    )
  ) {
    multiplier *= options.completionWindow === '2h' ? 0.7 : 0.6;
  }
  return multiplier === 1
    ? modelRates
    : { ...modelRates, text: applyRateMultiplier(modelRates.text, multiplier) };
}

export function hasUnpricedAzureResponsesToolUsage(data: any): boolean {
  const output = Array.isArray(data?.output) ? data.output : [];
  if (
    output.some((item: any) =>
      ['file_search_call', 'code_interpreter_call', 'image_generation_call'].includes(item?.type),
    )
  ) {
    return true;
  }
  const webSearch = data?.tool_usage?.web_search;
  const requests = webSearch?.num_requests;
  if (typeof requests === 'number' && Number.isFinite(requests) && requests >= 0) {
    return requests > 0;
  }
  return webSearch != null || output.some((item: any) => item?.type === 'web_search_call');
}

export function usesAzureOpenAiBilling(
  config: OpenAIBillingConfig,
  resolvedApiUrl: string | undefined,
  provider: string | undefined,
): boolean {
  if (provider === 'azure' || provider === 'azure-openai') {
    return true;
  }
  const endpoint = resolvedApiUrl || config.apiHost || config.apiBaseUrl;
  if (!endpoint) {
    return false;
  }
  if (isAzureOpenAiEndpoint(endpoint)) {
    return true;
  }
  try {
    const url = new URL(
      /^[a-z][a-z0-9+.-]*:\/\//i.test(endpoint) ? endpoint : `https://${endpoint}`,
    );
    return (
      url.hostname === 'gateway.ai.cloudflare.com' &&
      /^\/v1\/[^/]+\/[^/]+\/azure-openai(?:\/|$)/.test(url.pathname)
    );
  } catch {
    return false;
  }
}

function usesOpenAIRegionalProcessing(
  config: OpenAIBillingConfig,
  resolvedApiUrl: string | undefined,
): boolean {
  const endpoint = resolvedApiUrl || config.apiHost || config.apiBaseUrl;
  if (!endpoint) {
    return false;
  }

  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(endpoint) ? endpoint : `https://${endpoint}`;
  const hostname = normalizeOpenAiApiHost(URL.parse(url)?.hostname ?? '');
  return (
    OPENAI_REGIONAL_PROCESSING_HOSTNAMES.has(hostname) ||
    getBedrockBillingEndpoint(hostname)?.service === 'mantle'
  );
}

type BedrockPriceRoute = {
  region?: string;
  profile?: string;
  runtime: boolean;
  govCloud: boolean;
  standardTier: boolean;
  unpricedCacheWrite: boolean;
};

// null prevents first-party price fallback when AWS has no published price for this route.
function getBedrockGeoRates(
  model: string,
  usage: OpenAIBillingUsage,
  route: BedrockPriceRoute,
): OpenAITextRates | null | undefined {
  const terraOrLuna = model === 'gpt-5.6-terra' || model === 'gpt-5.6-luna';
  if (route.profile === 'in') {
    if (
      !terraOrLuna ||
      !route.runtime ||
      !/^ap-south-[12]$/.test(route.region ?? '') ||
      !route.standardTier ||
      route.unpricedCacheWrite
    ) {
      return null;
    }
    // The Terra and Luna cards price India profiles at the Commercial Geo CRIS rate.
    return applyRateMultiplier(
      getBaseTextRates(model, usage.totalInputTokens)!,
      OPENAI_REGIONAL_PROCESSING_MULTIPLIER,
    );
  }
  if (route.profile === 'us-gov' && (!route.govCloud || !terraOrLuna)) {
    return null;
  }
  if (!route.govCloud) {
    return undefined;
  }
  if (terraOrLuna) {
    return route.standardTier &&
      !route.unpricedCacheWrite &&
      (!route.runtime || route.profile === 'us-gov')
      ? getBedrockGovCloudTextRates(model, usage.totalInputTokens)
      : null;
  }
  if (model === 'gpt-5.4') {
    return route.region === 'us-gov-west-1' &&
      !route.runtime &&
      route.standardTier &&
      usage.totalInputTokens <= GPT_LONG_CONTEXT_THRESHOLD &&
      usage.cacheWriteInputTokens === 0
      ? { input: perMillion(3.375), cachedInput: perMillion(0.3375), output: perMillion(20.25) }
      : null;
  }
  return undefined;
}

function isBedrockGptProfileRegion(profile: string | undefined, region: string): boolean {
  if (/^(?:us-(?:east|west)-[12]|ca-(?:central|west)-1)$/.test(region)) {
    return profile === 'us' || profile === 'global';
  }
  // Additional Global CRIS source regions listed in the AWS model cards.
  return (
    profile === 'global' &&
    (/^eu-(?:central-[12]|north-1|south-[12]|west-[123])$/.test(region) ||
      /^ap-(?:east-2|northeast-[123]|south-[12]|southeast-[1-7])$/.test(region) ||
      ['af-south-1', 'il-central-1', 'mx-central-1', 'sa-east-1'].includes(region))
  );
}

function getBedrockGptRates(
  model: string,
  inputTokens: number,
  tier: OpenAIProcessingTier,
  route: BedrockPriceRoute,
  createdAt: number | undefined,
): OpenAITextRates | null {
  const modelId = `openai.${model}`;
  const ultrafast = tier === 'ultrafast' && BEDROCK_ULTRAFAST_MODELS.has(modelId);
  if (
    (!route.standardTier && !ultrafast) ||
    route.unpricedCacheWrite ||
    !route.region ||
    route.govCloud
  ) {
    return null;
  }
  const regions = BEDROCK_OPENAI_MANTLE_REGIONS.get(modelId);
  if (route.runtime) {
    // The catalog's GPT-6 models and general-purpose GPT-5.6 models have Runtime rates.
    const priced =
      regions && (model.startsWith('gpt-6') || /^gpt-5\.6-(sol|terra|luna)$/.test(model));
    if (!priced || !isBedrockGptProfileRegion(route.profile, route.region)) {
      return null;
    }
  } else if (!regions?.includes(route.region) || (ultrafast && route.region !== 'us-east-1')) {
    return null;
  }
  // Commercial Bedrock token prices match the equivalent OpenAI service. Global
  // CRIS uses global rates; Mantle and US profiles include the regional premium.
  // https://developers.openai.com/api/docs/guides/amazon-bedrock#pricing
  // https://aws.amazon.com/bedrock/pricing/ (GPT-6.2 Astra Ultrafast promotion)
  // https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-6-3-astra.html#model-card-openai-gpt-6-3-astra-pricing
  // https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-6-2-cyber.html#model-card-openai-gpt-6-2-cyber-pricing
  const rates = ultrafast
    ? getUltrafastModelRates(model, inputTokens, createdAt)?.text
    : getBaseTextRates(model, inputTokens);
  if (!rates || (route.runtime && route.profile === 'global')) {
    return rates ?? null;
  }
  return applyRateMultiplier(rates, OPENAI_REGIONAL_PROCESSING_MULTIPLIER);
}

function requiresBedrockRoute(model: string): boolean {
  return (
    HEALTHCARE_BASE_MODELS.has(model) ||
    OPENAI_GPT6_CYBER_MODELS.includes(model) ||
    GPT_6_3_ASTRA_MODELS.has(model) ||
    GPT_6_2_MODELS.has(model) ||
    BEDROCK_ULTRAFAST_MODELS.has(`openai.${model}`)
  );
}

function getBedrockTextRates(
  modelName: string,
  config: OpenAIBillingConfig,
  options: OpenAIBillingOptions,
  tier: OpenAIProcessingTier,
  usage: OpenAIBillingUsage,
): OpenAITextRates | null | undefined {
  const hasBedrockBillingMarker = modelName.startsWith('bedrock:');
  const endpoint = getBedrockBillingEndpoint(
    URL.parse(options.apiUrl ?? config.apiBaseUrl ?? '')?.hostname,
  );
  if (!endpoint && !hasBedrockBillingMarker && options.provider !== 'bedrock') {
    return undefined;
  }
  // First-party Healthcare rates don't apply to AWS endpoints, including namespaced wire IDs.
  if (modelName.endsWith('-healthcare')) {
    return null;
  }
  const modelId = modelName.replace(/^bedrock:/, '');
  // Generic OpenAI clients send Bedrock's wire model ID. Only interpret its
  // namespace and inference profile on the corresponding AWS service endpoint.
  const runtimeProfile =
    endpoint?.service === 'runtime'
      ? getBedrockGptInferenceProfile(modelId, endpoint.region)
      : null;
  const billingModelName =
    runtimeProfile?.model ??
    normalizeGpt6DaybreakAlias(
      endpoint?.service === 'mantle' ? modelId.replace(/^openai\./, '') : modelId,
    );
  const profile = runtimeProfile?.scope ?? options.bedrockProfile;
  const region = endpoint?.region ?? options.region ?? config.region;
  // A system profile also identifies Runtime when its adapter uses a customer proxy.
  const runtime = endpoint ? endpoint.service === 'runtime' : profile !== undefined;
  if (isBedrockGemma4Model(modelId)) {
    return runtime ? null : getGemma4MantleRates(modelId, region, options.serviceTier);
  }
  const standardTier = [undefined, null, 'default', 'standard'].includes(options.serviceTier);
  const unpricedCacheWrite =
    usage.cacheWrite12hInputTokens > 0 &&
    config.inputCost === undefined &&
    config.cost === undefined;
  const route = {
    region,
    runtime,
    standardTier,
    unpricedCacheWrite,
    profile,
    govCloud: region ? BEDROCK_GOVCLOUD_REGION.test(region) : profile === 'us-gov',
  };
  const geoRates = getBedrockGeoRates(billingModelName, usage, route);
  if (geoRates !== undefined) {
    return geoRates;
  }
  const runtimeGptProfile = runtime && profile && /^gpt-\d/.test(billingModelName);
  // Preserve legacy standard estimates without a route, but never fall through
  // to first-party pricing for a known Bedrock region or a nonstandard tier.
  if (
    runtimeGptProfile ||
    requiresBedrockRoute(billingModelName) ||
    (isGpt6Model(billingModelName) && (region || !standardTier))
  ) {
    return getBedrockGptRates(
      billingModelName,
      usage.totalInputTokens,
      tier,
      route,
      options.createdAt,
    );
  }
  if (billingModelName === 'gpt-daybreak-blue-5.6-sol') {
    if (runtime || region !== 'us-east-2' || !standardTier || unpricedCacheWrite) {
      return null;
    }
    return applyRateMultiplier(
      getBaseTextRates('gpt-5.6-sol', usage.totalInputTokens)!,
      OPENAI_REGIONAL_PROCESSING_MULTIPLIER,
    );
  }
  if (runtime || tier !== 'standard' || (!endpoint && !hasBedrockBillingMarker)) {
    return undefined;
  }
  if (billingModelName === 'gpt-5.6-cyber') {
    if (
      !region ||
      !standardTier ||
      usage.totalInputTokens > GPT_LONG_CONTEXT_THRESHOLD ||
      unpricedCacheWrite
    ) {
      return undefined;
    }
    return BEDROCK_CYBER_RATES.get(region);
  }
  const baseRates = BEDROCK_MANTLE_TEXT_RATES[billingModelName];
  return baseRates &&
    GPT_5_6_MODELS.has(billingModelName) &&
    usage.totalInputTokens > GPT_LONG_CONTEXT_THRESHOLD
    ? { ...applyRateMultiplier(baseRates, 2), output: (baseRates.output ?? 0) * 1.5 }
    : baseRates;
}

function applyRateMultiplier(rates: OpenAITextRates, multiplier: number): OpenAITextRates {
  return {
    input: rates.input * multiplier,
    ...(rates.cachedInput === undefined ? {} : { cachedInput: rates.cachedInput * multiplier }),
    ...(rates.cacheWriteInput === undefined
      ? {}
      : { cacheWriteInput: rates.cacheWriteInput * multiplier }),
    ...(rates.output === undefined ? {} : { output: rates.output * multiplier }),
  };
}

type OpenAIUsageParts = {
  usage: any;
  inputDetails: any;
  outputDetails: any;
  hasOutputBreakdown: boolean;
};

function hasModalityCounts(details?: Record<string, unknown>) {
  return ['text_tokens', 'image_tokens', 'audio_tokens'].some(
    (key) => typeof details?.[key] === 'number',
  );
}

function getOpenAIUsageParts(rawUsage: any): OpenAIUsageParts {
  const usage = rawUsage?.usage ?? rawUsage ?? {};
  const inputDetails =
    usage.prompt_tokens_details ?? usage.input_tokens_details ?? usage.input_token_details ?? {};
  const outputDetails =
    usage.completion_tokens_details ??
    usage.output_tokens_details ??
    usage.output_token_details ??
    {};

  return {
    usage,
    inputDetails,
    outputDetails,
    hasOutputBreakdown: hasModalityCounts(outputDetails),
  };
}

export type OpenAITokenUsageSummary = {
  prompt?: number;
  completion?: number;
  cached?: number;
  completionDetails?: {
    cacheCreationInputTokens?: number;
  };
};

export function calculateOpenAIUsageCostFromTokenUsage(
  modelName: string | undefined,
  tokenUsage: OpenAITokenUsageSummary | undefined,
): number | undefined {
  if (!modelName || !tokenUsage) {
    return undefined;
  }

  const billingModelName = modelName.replace(/^openai\./, '');
  // Summarized Codex usage omits the endpoint, region, and effective Bedrock service tier.
  if (modelName.startsWith('openai.') && requiresBedrockRoute(billingModelName)) {
    return undefined;
  }
  const cacheWriteTokens = tokenUsage.completionDetails?.cacheCreationInputTokens;

  const cost = calculateOpenAIUsageCost(
    billingModelName,
    {},
    {
      prompt_tokens: tokenUsage.prompt,
      completion_tokens: tokenUsage.completion,
      prompt_tokens_details: {
        cached_tokens: tokenUsage.cached ?? 0,
        ...(cacheWriteTokens === undefined ? {} : { cache_write_tokens: cacheWriteTokens }),
      },
    },
  );

  return cost !== undefined && modelName.startsWith('openai.')
    ? cost * OPENAI_REGIONAL_PROCESSING_MULTIPLIER
    : cost;
}

function normalizeServiceTier(serviceTier: string | null | undefined): OpenAIProcessingTier {
  switch (serviceTier) {
    case 'priority':
      return 'fast';
    case 'batch':
    case 'flex':
    case 'fast':
    case 'ultrafast':
      return serviceTier;
    default:
      return 'standard';
  }
}

function getBaseTextRates(
  modelName: string,
  totalInputTokens: number,
): OpenAITextRates | undefined {
  const model = TEXT_MODELS_BY_ID.get(modelName);
  if (!model?.cost) {
    return undefined;
  }

  const longContext =
    model.cost.longContext && totalInputTokens > model.cost.longContext.threshold
      ? model.cost.longContext
      : undefined;

  return {
    input: longContext?.input ?? model.cost.input,
    cachedInput:
      (longContext ? LONG_CONTEXT_CACHED_INPUT_RATES[modelName] : undefined) ??
      STANDARD_CACHED_INPUT_RATES[modelName],
    ...(CACHE_WRITE_MODELS.has(modelName)
      ? { cacheWriteInput: (longContext?.input ?? model.cost.input) * 1.25 }
      : {}),
    output: longContext?.output ?? model.cost.output,
  };
}

const TRUSTED_ACCESS_MODELS = new Set([
  ...OPENAI_GPT6_CYBER_MODELS,
  ...OPENAI_DAYBREAK_ALIASES.keys(),
  'gpt-5.6-cyber',
  'gpt-rosalind-research',
  'gpt-rosalind-discovery',
]);

function getTrustedAccessModelRates(
  modelName: string,
  totalInputTokens: number,
  options: { serviceTier?: string | null; apiUrl?: string; regionalProcessing?: boolean },
): OpenAIModelRates | undefined {
  const underlyingModel = OPENAI_DAYBREAK_ALIASES.get(modelName) ?? modelName;
  if (
    !options.apiUrl ||
    options.regionalProcessing ||
    ![undefined, null, 'default', 'standard'].includes(options.serviceTier)
  ) {
    return undefined;
  }
  if (normalizeOpenAiApiHost(URL.parse(options.apiUrl)?.hostname ?? '') !== 'api.openai.com') {
    return undefined;
  }

  if (underlyingModel === 'gpt-rosalind-research' || underlyingModel === 'gpt-rosalind-discovery') {
    return { text: { input: perMillion(5), cachedInput: perMillion(0.5), output: perMillion(25) } };
  }

  if (underlyingModel !== 'gpt-5.6-cyber') {
    const text = getBaseTextRates(underlyingModel, totalInputTokens);
    return text ? { text } : undefined;
  }

  // GPT-5.6 Cyber has no long-context rates.
  // https://developers.openai.com/api/docs/models/gpt-daybreak-red-latest
  if (totalInputTokens > GPT_LONG_CONTEXT_THRESHOLD) {
    return undefined;
  }
  return {
    text: {
      input: perMillion(12.5),
      cachedInput: perMillion(1.25),
      cacheWriteInput: perMillion(15.625),
      output: perMillion(75),
    },
  };
}

function getFineTunedModelRates(
  modelName: string,
  tier: OpenAIProcessingTier,
): OpenAIModelRates | undefined {
  const fineTunedBaseModel = Object.keys(FINE_TUNED_TEXT_RATES).find(
    (candidate) => modelName === candidate || modelName.startsWith(`${candidate}:`),
  );
  if (!fineTunedBaseModel || tier === 'flex' || tier === 'fast') {
    return undefined;
  }

  const text = FINE_TUNED_TEXT_RATES[fineTunedBaseModel];
  const batchOverride = FINE_TUNED_BATCH_OVERRIDES[fineTunedBaseModel];
  return {
    text:
      tier === 'batch'
        ? (batchOverride ?? {
            input: text.input * 0.5,
            ...(text.cachedInput === undefined ? {} : { cachedInput: text.cachedInput * 0.5 }),
            ...(text.output === undefined ? {} : { output: text.output * 0.5 }),
          })
        : text,
  };
}

function getCompleteTextCostOverrides(config: OpenAIBillingConfig): OpenAITextRates | undefined {
  const input = config.inputCost ?? config.cost;
  const output = config.outputCost ?? config.cost;
  return input === undefined || output === undefined ? undefined : { input, output };
}

function getCompleteAudioCostOverrides(
  config: OpenAIBillingConfig,
  usage: OpenAIBillingUsage,
): OpenAIModalRates | undefined {
  const input = config.audioInputCost ?? config.audioCost;
  const output = config.audioOutputCost ?? config.audioCost;
  if (
    (input === undefined && output === undefined) ||
    (usage.audioInputTokens > 0 && input === undefined) ||
    (usage.audioOutputTokens > 0 && output === undefined)
  ) {
    return undefined;
  }
  return { input, output };
}

function getFastTextRates(
  modelName: string,
  totalInputTokens: number,
): OpenAITextRates | undefined {
  const rates = FAST_TEXT_RATES[modelName];
  const longContext = TEXT_MODELS_BY_ID.get(modelName)?.cost?.longContext;
  if (!longContext || totalInputTokens <= longContext.threshold) {
    return rates;
  }

  if (!CACHE_WRITE_MODELS.has(modelName)) {
    return undefined;
  }

  return {
    ...applyRateMultiplier(rates, 2),
    ...(rates.output === undefined ? {} : { output: rates.output * 1.5 }),
  };
}

function getUltrafastModelRates(
  modelName: string,
  totalInputTokens: number,
  createdAt: number | undefined,
): OpenAIModelRates | undefined {
  // https://developers.openai.com/api/docs/pricing?latest-pricing=ultrafast
  const isGpt62 = GPT_6_2_MODELS.has(modelName);
  if (!isGpt62 && modelName !== 'gpt-6-astra' && modelName !== 'gpt-6.1-sol') {
    return undefined;
  }
  const promotional =
    isGpt62 && (createdAt ?? Date.now() / 1000) < GPT_6_2_ULTRAFAST_LIST_PRICE_START;
  const text = getBaseTextRates(modelName, totalInputTokens);
  return text ? { text: applyRateMultiplier(text, promotional ? 3 : 6) } : undefined;
}

function getModelRates(
  modelName: string,
  tier: OpenAIProcessingTier,
  totalInputTokens: number,
  createdAt: number | undefined,
): OpenAIModelRates | undefined {
  if (tier === 'ultrafast') {
    return getUltrafastModelRates(modelName, totalInputTokens, createdAt);
  }

  if (modelName.startsWith('ft:')) {
    return getFineTunedModelRates(modelName, tier);
  }

  if (modelName.startsWith('gpt-image-1.5-')) {
    return IMAGE_MODEL_RATES['gpt-image-1.5'];
  }

  if (modelName.startsWith('gpt-image-1-mini-')) {
    return IMAGE_MODEL_RATES['gpt-image-1-mini'];
  }

  if (modelName.startsWith('gpt-image-1-')) {
    return IMAGE_MODEL_RATES['gpt-image-1'];
  }

  if (IMAGE_MODEL_RATES[modelName]) {
    return IMAGE_MODEL_RATES[modelName];
  }

  if (REALTIME_MODAL_RATES[modelName]) {
    return REALTIME_MODAL_RATES[modelName];
  }

  if (EMBEDDING_RATES[modelName]) {
    const text = EMBEDDING_RATES[modelName];
    return {
      text:
        tier === 'batch'
          ? {
              input: text.input * 0.5,
            }
          : text,
    };
  }

  // The current pricing table leaves GPT-5.5 Pro long-context Batch/Flex blank.
  // GPT-5.4 Pro has explicit long-context rates and must not share this exclusion.
  if (
    (modelName === 'gpt-5.5-pro' || modelName === 'gpt-5.5-pro-2026-04-23') &&
    totalInputTokens > GPT_LONG_CONTEXT_THRESHOLD &&
    (tier === 'batch' || tier === 'flex')
  ) {
    return undefined;
  }

  const model = TEXT_MODELS_BY_ID.get(modelName);
  if (tier === 'fast' && FAST_TEXT_RATES[modelName]) {
    const text = getFastTextRates(modelName, totalInputTokens);
    return text ? { text } : undefined;
  }

  const text = getBaseTextRates(modelName, totalInputTokens);
  if (!text) {
    return undefined;
  }

  const discountedText =
    tier === 'batch' || (tier === 'flex' && FLEX_SUPPORTED_TEXT_MODELS.has(modelName))
      ? {
          input: text.input * 0.5,
          ...(text.cachedInput === undefined ? {} : { cachedInput: text.cachedInput * 0.5 }),
          ...(text.cacheWriteInput === undefined
            ? {}
            : { cacheWriteInput: text.cacheWriteInput * 0.5 }),
          ...(text.output === undefined ? {} : { output: text.output * 0.5 }),
        }
      : text;

  if (tier === 'flex' && discountedText === text) {
    return undefined;
  }

  return {
    text: discountedText,
    ...(model?.cost?.audioInput || model?.cost?.audioOutput
      ? {
          audio: {
            input: model.cost.audioInput,
            output: model.cost.audioOutput,
          },
        }
      : {}),
  };
}

function getNumericValue(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function extractOpenAIBillingUsage(rawUsage: any): OpenAIBillingUsage {
  const { usage, inputDetails, outputDetails } = getOpenAIUsageParts(rawUsage);

  const totalOutputTokens = getNumericValue(usage.completion_tokens ?? usage.output_tokens);
  const reportedInputTokens = getNumericValue(usage.prompt_tokens ?? usage.input_tokens);
  const totalInputTokens =
    reportedInputTokens === 0 && totalOutputTokens === 0
      ? getNumericValue(usage.total_tokens)
      : reportedInputTokens;
  const audioInputTokens = getNumericValue(
    inputDetails.audio_tokens ?? usage.audio_prompt_tokens ?? usage.audio_input_tokens,
  );
  const imageInputTokens = getNumericValue(inputDetails.image_tokens);
  const textInputTokens = getNumericValue(
    inputDetails.text_tokens ?? Math.max(totalInputTokens - audioInputTokens - imageInputTokens, 0),
  );
  const audioOutputTokens = getNumericValue(
    outputDetails.audio_tokens ?? usage.audio_completion_tokens ?? usage.audio_output_tokens,
  );
  const imageOutputTokens = getNumericValue(outputDetails.image_tokens);
  const textOutputTokens = getNumericValue(
    outputDetails.text_tokens ??
      Math.max(totalOutputTokens - audioOutputTokens - imageOutputTokens, 0),
  );
  const cachedInputDetails = inputDetails.cached_tokens_details ?? {};

  return {
    totalInputTokens,
    cachedInputTokens: getOpenAICacheReadInputTokens(usage) ?? 0,
    cacheWriteInputTokens: getOpenAICacheWriteInputTokens(usage) ?? 0,
    cacheWrite12hInputTokens: getNumericValue(
      inputDetails.cache_write_tokens_details?.ttl_12h_tokens,
    ),
    cachedTextInputTokens: getNumericValue(cachedInputDetails.text_tokens),
    cachedAudioInputTokens: getNumericValue(cachedInputDetails.audio_tokens),
    cachedImageInputTokens: getNumericValue(cachedInputDetails.image_tokens),
    textInputTokens,
    audioInputTokens,
    imageInputTokens,
    totalOutputTokens,
    textOutputTokens,
    audioOutputTokens,
    imageOutputTokens,
  };
}

function cachedModalityTotal(usage: OpenAIBillingUsage) {
  return usage.cachedTextInputTokens + usage.cachedAudioInputTokens + usage.cachedImageInputTokens;
}

export function hasValidOpenAITokenBreakdown(rawUsage: unknown) {
  const usage = extractOpenAIBillingUsage(rawUsage);
  const { inputDetails, outputDetails } = getOpenAIUsageParts(rawUsage);
  const input = usage.textInputTokens + usage.audioInputTokens + usage.imageInputTokens;
  const output = usage.textOutputTokens + usage.audioOutputTokens + usage.imageOutputTokens;
  const predictions =
    getNumericValue(outputDetails.accepted_prediction_tokens) +
    getNumericValue(outputDetails.rejected_prediction_tokens);
  const reads = cachedModalityTotal(usage);
  const writes30m = getNumericValue(inputDetails.cache_write_tokens_details?.ttl_30m_tokens);
  return (
    input === usage.totalInputTokens &&
    output === usage.totalOutputTokens &&
    predictions <= output &&
    getNumericValue(outputDetails.reasoning_tokens) <= output &&
    usage.cachedInputTokens + usage.cacheWriteInputTokens <= usage.totalInputTokens &&
    (!hasModalityCounts(inputDetails.cached_tokens_details) || reads === usage.cachedInputTokens) &&
    usage.cachedTextInputTokens <= usage.textInputTokens &&
    usage.cachedAudioInputTokens <= usage.audioInputTokens &&
    usage.cachedImageInputTokens <= usage.imageInputTokens &&
    writes30m + usage.cacheWrite12hInputTokens <= usage.cacheWriteInputTokens
  );
}

function splitCachedInputTokens(
  usage: OpenAIBillingUsage,
): Pick<OpenAIBillingUsage, 'textInputTokens' | 'audioInputTokens' | 'imageInputTokens'> {
  if (usage.cachedInputTokens <= 0) {
    return {
      textInputTokens: 0,
      audioInputTokens: 0,
      imageInputTokens: 0,
    };
  }

  if (cachedModalityTotal(usage) > 0) {
    return {
      textInputTokens: Math.min(usage.cachedTextInputTokens, usage.textInputTokens),
      audioInputTokens: Math.min(usage.cachedAudioInputTokens, usage.audioInputTokens),
      imageInputTokens: Math.min(usage.cachedImageInputTokens, usage.imageInputTokens),
    };
  }

  if (usage.audioInputTokens === 0 && usage.imageInputTokens === 0) {
    return {
      textInputTokens: Math.min(usage.cachedInputTokens, usage.textInputTokens),
      audioInputTokens: 0,
      imageInputTokens: 0,
    };
  }

  if (usage.textInputTokens === 0 && usage.imageInputTokens === 0) {
    return {
      textInputTokens: 0,
      audioInputTokens: Math.min(usage.cachedInputTokens, usage.audioInputTokens),
      imageInputTokens: 0,
    };
  }

  if (usage.textInputTokens === 0 && usage.audioInputTokens === 0) {
    return {
      textInputTokens: 0,
      audioInputTokens: 0,
      imageInputTokens: Math.min(usage.cachedInputTokens, usage.imageInputTokens),
    };
  }

  // Older payloads expose only a total cached-token count.
  // Attribute mixed-modality cached input to text so the fallback remains deterministic.
  return {
    textInputTokens: Math.min(usage.cachedInputTokens, usage.textInputTokens),
    audioInputTokens: 0,
    imageInputTokens: 0,
  };
}

function calculateTextCost(
  rates: OpenAITextRates,
  usage: OpenAIBillingUsage,
  cachedTextInputTokens: number,
  config: OpenAIBillingConfig,
): number {
  const textInputCost = config.inputCost ?? config.cost ?? rates.input;
  const cachedInputCost = config.inputCost ?? config.cost ?? rates.cachedInput ?? textInputCost;
  const cacheWriteInputCost =
    config.inputCost ?? config.cost ?? rates.cacheWriteInput ?? textInputCost;
  const outputCost = config.outputCost ?? config.cost ?? rates.output ?? 0;
  const cacheWriteInputTokens = Math.min(
    usage.cacheWriteInputTokens,
    Math.max(usage.textInputTokens - cachedTextInputTokens, 0),
  );
  // The lifetime breakdown is a partition of cache_write_tokens. Older responses
  // report only the total and use the original 30-minute write rate.
  const writes12h = Math.max(0, Math.min(usage.cacheWrite12hInputTokens, cacheWriteInputTokens));
  const writeRate12h =
    config.inputCost ??
    config.cost ??
    (rates.cacheWriteInput === undefined ? textInputCost : 2 * rates.cacheWriteInput);
  const uncachedTextInputTokens = Math.max(
    usage.textInputTokens - cachedTextInputTokens - cacheWriteInputTokens,
    0,
  );

  return (
    uncachedTextInputTokens * textInputCost +
    cachedTextInputTokens * cachedInputCost +
    (cacheWriteInputTokens - writes12h) * cacheWriteInputCost +
    writes12h * writeRate12h +
    usage.textOutputTokens * outputCost
  );
}

function calculateModalCost(
  rates: OpenAIModalRates | undefined,
  inputTokens: number,
  cachedInputTokens: number,
  outputTokens: number,
  overrides: {
    input?: number;
    cachedInput?: number;
    output?: number;
  },
): number {
  if (!rates) {
    return 0;
  }

  const inputCost = overrides.input ?? rates.input ?? 0;
  const cachedInputCost = overrides.cachedInput ?? rates.cachedInput ?? inputCost;
  const outputCost = overrides.output ?? rates.output ?? 0;
  const uncachedInputTokens = Math.max(inputTokens - cachedInputTokens, 0);

  return (
    uncachedInputTokens * inputCost +
    cachedInputTokens * cachedInputCost +
    outputTokens * outputCost
  );
}

export function calculateCustomUsageCost(
  usage: OpenAIBillingUsage,
  config: OpenAIBillingConfig,
  cachedResponse: boolean | undefined,
): number | undefined {
  const tokenRates = [
    [Math.max(usage.totalInputTokens - usage.audioInputTokens, 0), config.inputCost ?? config.cost],
    [
      Math.max(usage.totalOutputTokens - usage.audioOutputTokens, 0),
      config.outputCost ?? config.cost,
    ],
    [usage.audioInputTokens, config.audioInputCost ?? config.audioCost],
    [usage.audioOutputTokens, config.audioOutputCost ?? config.audioCost],
  ] as const;
  if (
    tokenRates.every(([, rate]) => rate === undefined) ||
    tokenRates.some(([tokens, rate]) => tokens > 0 && rate === undefined)
  ) {
    return undefined;
  }
  return cachedResponse
    ? 0
    : tokenRates.reduce((total, [tokens, rate]) => total + tokens * (rate ?? 0), 0);
}

export function calculateOpenAIUsageCost(
  modelName: string,
  config: OpenAIBillingConfig,
  rawUsage: any,
  options: OpenAIBillingOptions = {},
): number | undefined {
  if (!rawUsage) {
    return undefined;
  }
  const usageParts = getOpenAIUsageParts(rawUsage);
  const usage = extractOpenAIBillingUsage(rawUsage);
  const gpt6Variant = getGpt6Variant(modelName);
  const healthcareBase = HEALTHCARE_BASE_MODELS.get(modelName);
  if (
    gpt6Variant !== undefined &&
    (gpt6Variant !== 'astra' || healthcareBase) &&
    usesAzureOpenAiBilling(config, options.apiUrl, options.provider)
  ) {
    const inputRate = config.inputCost ?? config.cost;
    const outputRate = config.outputCost ?? config.cost;
    if (
      (inputRate === undefined && outputRate === undefined) ||
      (usage.totalInputTokens > 0 && inputRate === undefined) ||
      (usage.totalOutputTokens > 0 && outputRate === undefined)
    ) {
      return undefined;
    }
    return options.cachedResponse
      ? 0
      : usage.totalInputTokens * (inputRate ?? 0) + usage.totalOutputTokens * (outputRate ?? 0);
  }
  const standardTier = ['default', 'standard', 'auto'].includes(options.serviceTier ?? 'default');
  if (modelName === 'chat-latest' && !standardTier) {
    return options.cachedResponse ? 0 : calculateCustomUsageCost(usage, config, false);
  }
  const tier = normalizeServiceTier(options.serviceTier);
  const inputOverride = config.inputCost ?? config.cost;
  // Fast and the two older Standard Healthcare configurations have no cache-write rates.
  // https://developers.openai.com/api/docs/pricing#healthcare-model-configurations
  const unpricedHealthcareWrites =
    healthcareBase !== undefined &&
    (tier === 'fast' || healthcareBase === 'gpt-6-astra' || healthcareBase === 'gpt-6.1-sol');
  if (
    (healthcareBase && !standardTier && tier !== 'fast') ||
    (unpricedHealthcareWrites && usage.cacheWriteInputTokens > 0 && inputOverride === undefined)
  ) {
    return calculateCustomUsageCost(usage, config, options.cachedResponse);
  }
  const bedrockTextRates = getBedrockTextRates(modelName, config, options, tier, usage);
  if (bedrockTextRates === null) {
    return calculateCustomUsageCost(usage, config, options.cachedResponse);
  }
  const catalogRates = bedrockTextRates
    ? { text: bedrockTextRates }
    : TRUSTED_ACCESS_MODELS.has(modelName)
      ? getTrustedAccessModelRates(modelName, usage.totalInputTokens, options)
      : getModelRates(healthcareBase ?? modelName, tier, usage.totalInputTokens, options.createdAt);
  const explicitTextRates = getCompleteTextCostOverrides(config);
  const explicitAudioRates = getCompleteAudioCostOverrides(config, usage);
  // Complete explicit rates are authoritative when no catalog entry applies, including for
  // namespaced gateway models. Audio rates need only cover directions used by the response.
  const modelRates =
    (catalogRates
      ? {
          ...catalogRates,
          ...(!catalogRates.audio && explicitAudioRates ? { audio: explicitAudioRates } : {}),
        }
      : undefined) ??
    (explicitTextRates
      ? {
          text: explicitTextRates,
          ...(explicitAudioRates ? { audio: explicitAudioRates } : {}),
        }
      : undefined);
  if (!modelRates) {
    return calculateCustomUsageCost(usage, config, options.cachedResponse);
  }
  const rates = bedrockTextRates
    ? modelRates
    : applyOpenAIProcessingRates(modelName, modelRates, config, options);

  if (options.cachedResponse) {
    return 0;
  }

  // Astra reports billable audio input tokens with the audio multiplier already applied.
  // They share text rates, including cache reads and writes, unless explicitly overridden.
  if (modelName === 'gpt-6.3-astra' && !rates.audio && usage.audioInputTokens > 0) {
    usage.textInputTokens += usage.audioInputTokens;
    usage.cachedTextInputTokens += usage.cachedAudioInputTokens;
    usage.audioInputTokens = 0;
    usage.cachedAudioInputTokens = 0;
  }
  if (!rates.audio && (usage.audioInputTokens > 0 || usage.audioOutputTokens > 0)) {
    return undefined;
  }

  const textInputCost = inputOverride ?? rates.text.input;
  const cacheWriteInputCost = inputOverride ?? rates.text.cacheWriteInput ?? textInputCost;
  // Bedrock GPT-5.6 Daybreak supports prompt caching only on Responses. Chat Completions
  // reports prompt_tokens and can omit cache-write counts entirely.
  const isBedrockDaybreakChat =
    bedrockTextRates &&
    ['gpt-5.6-cyber', 'gpt-daybreak-blue-5.6-sol'].includes(modelName.replace(/^bedrock:/, '')) &&
    typeof usageParts.usage.prompt_tokens === 'number';
  if (
    cacheWriteInputCost !== textInputCost &&
    !isBedrockDaybreakChat &&
    !unpricedHealthcareWrites &&
    getOpenAICacheWriteInputTokens(usageParts.usage) === undefined
  ) {
    return undefined;
  }

  const { hasOutputBreakdown } = usageParts;

  if (
    rates.image?.output &&
    rates.text.output &&
    usage.totalOutputTokens > 0 &&
    usage.imageOutputTokens === 0 &&
    !hasOutputBreakdown
  ) {
    return undefined;
  }

  if (
    rates.image?.output &&
    rates.text.output === undefined &&
    usage.totalOutputTokens > 0 &&
    usage.imageOutputTokens === 0 &&
    usage.audioOutputTokens === 0 &&
    usage.textOutputTokens === usage.totalOutputTokens
  ) {
    usage.imageOutputTokens = usage.totalOutputTokens;
    usage.textOutputTokens = 0;
  }

  if (
    !catalogRates &&
    !rates.image &&
    (usage.imageInputTokens > 0 || usage.imageOutputTokens > 0)
  ) {
    return undefined;
  }

  if (!rates.image) {
    usage.textInputTokens += usage.imageInputTokens;
    usage.cachedTextInputTokens += usage.cachedImageInputTokens;
    usage.imageInputTokens = 0;
    usage.cachedImageInputTokens = 0;
  }

  const cachedInput = splitCachedInputTokens(usage);
  const textCost = calculateTextCost(rates.text, usage, cachedInput.textInputTokens, config);
  const audioCost = calculateModalCost(
    rates.audio,
    usage.audioInputTokens,
    cachedInput.audioInputTokens,
    usage.audioOutputTokens,
    {
      input: config.audioInputCost ?? config.audioCost,
      cachedInput: config.audioInputCost ?? config.audioCost,
      output: config.audioOutputCost ?? config.audioCost,
    },
  );
  const imageCost = calculateModalCost(
    rates.image,
    usage.imageInputTokens,
    cachedInput.imageInputTokens,
    usage.imageOutputTokens,
    {},
  );

  return textCost + audioCost + imageCost;
}

function isReasoningModel(modelName: string): boolean {
  const capabilityModelName = modelName.replace(/^bedrock:/, '').replace(/(^|\/)ft:/, '$1');
  return (
    capabilityModelName.startsWith('gpt-5') ||
    capabilityModelName === 'gpt-rosalind-research' ||
    /(^|\/)gpt-daybreak-(?:blue|red)-latest$/.test(capabilityModelName) ||
    isGpt6Model(capabilityModelName) ||
    capabilityModelName.startsWith('o1') ||
    capabilityModelName.startsWith('o3') ||
    capabilityModelName.startsWith('o4') ||
    capabilityModelName.includes('deep-research')
  );
}

type OpenAIToolCostConfig = ProviderConfig & {
  tools?: Array<{ type?: unknown } | undefined>;
};

export function calculateObservableOpenAIToolCost(
  data: any,
  modelName: string,
  config: OpenAIToolCostConfig = {},
): number {
  if (!Array.isArray(data?.output)) {
    return 0;
  }

  const webSearchToolType = getOpenAiSearchToolType(config.tools);
  let total = 0;
  for (const item of data.output) {
    if (item?.type === 'web_search_call' && item.action?.type === 'search') {
      total += webSearchToolType === 'web_search' || isReasoningModel(modelName) ? 0.01 : 0.025;
    } else if (item?.type === 'file_search_call') {
      total += 0.0025;
    }
  }

  return total;
}
