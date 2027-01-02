import OpenAI from 'openai';
import { describe, expect, it } from 'vitest';
import { calculateOpenAIUsageCost } from '../../../src/providers/openai/billing';
import { isKnownOpenAiLiveModel } from '../../../src/providers/openai/routing';
import {
  assertOpenAiApiModel,
  calculateOpenAICost,
  calculateSafeOpenAICost,
  failApiCall,
  isCustomOpenAiEndpoint,
  OPENAI_CHAT_MODELS,
  OPENAI_DEEP_RESEARCH_MODELS,
  OPENAI_REALTIME_MODELS,
  OPENAI_RESPONSES_ONLY_MODELS,
  validateFunctionCall,
} from '../../../src/providers/openai/util';
import { getModelPricing } from '../../../src/providers/pricing';
import { isProviderResponseRateLimited } from '../../../src/scheduler/types';

const native = 'https://api.openai.com/v1';
const gateway = 'https://gateway.example/v1';

it('rejects a call to an unknown function even when the arguments fit a registered one', () => {
  const definition = { name: 'lookup', parameters: { type: 'object' as const, properties: {} } };
  expect(() => validateFunctionCall({ name: 'remove', arguments: '{}' }, [definition], {})).toThrow(
    /remove.*no function/,
  );
});

it('preserves the message from a non-SDK failure', () => {
  expect(failApiCall(new Error('Disconnected')).error).toContain('Disconnected');
});

const chat = OPENAI_CHAT_MODELS.map((m) => m.id);
const realtime = OPENAI_REALTIME_MODELS.map((m) => m.id);

describe('isKnownOpenAiLiveModel', () => {
  it.each([
    'gpt-live-1',
    'gpt-live-1.1',
    'gpt-live-1.2',
    'gpt-live-1-2026-09-01',
    'gpt-live-1.1-2026-11-20',
  ])('matches %s', (model) => {
    expect(isKnownOpenAiLiveModel(model)).toBe(true);
  });

  it.each([
    'gpt-live-transcribe',
    'gpt-live-1-preview',
    'gpt-live-1.10',
    'gpt-live-1x1',
    'gpt-live-11',
    'gpt-live-9.99-fakemodel',
    'vendor/gpt-live-1.1',
  ])('does not match %s', (model) => {
    expect(isKnownOpenAiLiveModel(model)).toBe(false);
  });
});

describe('model lifecycle', () => {
  it.each([
    'chatgpt-4o-latest',
    'o1-preview',
    'o1-preview-2024-09-12',
    'o1-mini',
    'o1-mini-2024-09-12',
    'gpt-4-0314',
    'gpt-4-32k',
    'gpt-4-32k-0314',
    'gpt-4-32k-0613',
    'gpt-4-turbo-preview',
    'gpt-4-0125-preview',
    'gpt-4-1106-vision-preview',
    'gpt-4-vision-preview',
    'gpt-3.5-turbo-0301',
    'gpt-3.5-turbo-0613',
    'gpt-3.5-turbo-16k',
    'gpt-3.5-turbo-16k-0613',
    'gpt-4o-search-preview-2025-03-11',
    'gpt-4o-mini-search-preview-2025-03-11',
    'gpt-4o-audio-preview',
    'gpt-4o-audio-preview-2024-10-01',
    'gpt-4o-audio-preview-2024-12-17',
    'gpt-4o-audio-preview-2025-06-03',
    'gpt-4o-mini-audio-preview',
    'gpt-5-chat-latest',
    'gpt-5',
    'gpt-5-2025-08-07',
    'gpt-5-mini',
    'gpt-5-mini-2025-08-07',
    'gpt-5-nano',
    'gpt-5-nano-2025-08-07',
    'gpt-5-pro',
    'gpt-5-pro-2025-10-06',
    'o3',
    'o3-2025-04-16',
    'o3-pro',
    'o3-pro-2025-06-10',
    'codex-mini-latest',
    'gpt-5.1-chat-latest',
    'gpt-audio-mini-2025-10-06',
    'computer-use-preview',
    'computer-use-preview-2025-03-11',
    'gpt-5-codex',
    'gpt-5.1-codex',
    'gpt-5.1-codex-max',
    'gpt-5.1-codex-mini',
    'gpt-5.2-codex',
    'o3-deep-research',
    'o3-deep-research-2025-06-26',
    'o4-mini-deep-research',
    'o4-mini-deep-research-2025-06-26',
    'gpt-4o-realtime-preview',
    'gpt-4o-realtime-preview-2024-10-01',
    'gpt-4o-realtime-preview-2024-12-17',
    'gpt-4o-realtime-preview-2025-06-03',
    'gpt-4o-mini-realtime-preview',
    'gpt-realtime-mini-2025-10-06',
    'gpt-5.2-chat-latest',
    'gpt-5.3-chat-latest',
    'gpt-4o-mini-audio-preview-2024-12-17',
    'gpt-4o-mini-realtime-preview-2024-12-17',
    'gpt-4o-mini-search-preview',
    'gpt-4o-search-preview',
    'gpt-3.5-turbo',
    'gpt-3.5-turbo-1106',
    'gpt-3.5-turbo-instruct',
    'babbage-002',
    'davinci-002',
    'gpt-4',
    'gpt-4-turbo',
    'gpt-4.1-nano',
    'gpt-4o-2024-05-13',
    'o1',
    'o1-pro',
    'o1-pro-2025-03-19',
    'o3-mini',
    'o4-mini',
  ])('rejects retired %s on the native endpoint and preserves historical pricing', (model) => {
    expect(() => assertOpenAiApiModel(model, native)).toThrow(/retired/);
    expect(() => assertOpenAiApiModel(model, gateway)).not.toThrow();
    expect(chat).not.toContain(model);
    expect(realtime).not.toContain(model);
    expect(getModelPricing('openai', model)?.input).toBeGreaterThan(0);
  });

  it.each([
    'api.openai.com.',
    'mtls.api.openai.com',
    'mtls-eu.api.openai.com.',
    'mtls-us.api.openai.com',
    'westus.privatelink.api.openai.com',
    'privatelink.enterprise.unified-1.api.openai.com',
    'privatelink.enterprise.unified-2.api.openai.com',
  ])('checks shutdowns on the native host %s', (host) => {
    expect(isCustomOpenAiEndpoint(`https://${host}/v1`)).toBe(false);
    expect(() => assertOpenAiApiModel('gpt-5', `https://${host}/v1`)).toThrow(/retired/);
    expect(() => assertOpenAiApiModel('gpt-5.5', `https://${host}/v1`)).not.toThrow();
    expect(() => assertOpenAiApiModel('gpt-5', `https://${host}.example/v1`)).not.toThrow();
  });

  it('allows explicit gpt-5-chat even after hiding it from discovery', () => {
    const model = 'gpt-5-chat';
    expect(chat).not.toContain(model);
    expect(() => assertOpenAiApiModel(model, native)).not.toThrow();
    expect(getModelPricing('openai', model)?.input).toBeGreaterThan(0);
  });

  it('exposes historical deep research metadata separately from current Responses models', () => {
    const research = OPENAI_DEEP_RESEARCH_MODELS.map(({ id }) => id);
    const current = OPENAI_RESPONSES_ONLY_MODELS.map(({ id }) => id);
    expect(current).toContain('gpt-5-codex-mini');
    for (const model of [
      'o3-deep-research',
      'o3-deep-research-2025-06-26',
      'o4-mini-deep-research',
      'o4-mini-deep-research-2025-06-26',
    ]) {
      expect(research).toContain(model);
      expect(current).not.toContain(model);
    }
  });

  it.each(['6.3-astra', '6.2-astra', '6.2-sol', '6-astra', '6.1-sol', '6.1-terra', '6-luna'])(
    'lists GPT-%s Healthcare for Responses with its base price',
    (variant) => {
      const base = `gpt-${variant}`;
      const model = `${base}-healthcare`;
      expect(OPENAI_RESPONSES_ONLY_MODELS.map(({ id }) => id)).toContain(model);
      expect(chat).not.toContain(model);
      expect(getModelPricing('openai', model)).toEqual(getModelPricing('openai', base));
    },
  );

  it('keeps current and announced models in the Chat catalog until shutdown', () => {
    expect(chat).toEqual(
      expect.arrayContaining([
        'gpt-5.4-mini',
        'gpt-5.4-nano',
        'gpt-5.5',
        'gpt-5.5-2026-04-23',
        'gpt-5.6',
        'gpt-5.6-sol',
        'gpt-5.6-terra',
        'gpt-5.6-luna',
        'gpt-6.1-sol',
        'gpt-audio-mini',
        'gpt-audio-mini-2025-12-15',
        'gpt-audio-1.5',
      ]),
    );
  });
});

// Published rates in USD per million tokens. Aliases have individual catalog entries.
describe('catalog prices available to custom providers', () => {
  it.each([
    [
      2.5,
      10,
      [
        'gpt-4o-search-preview',
        'gpt-4o-search-preview-2025-03-11',
        'gpt-4o-audio-preview-2025-06-03',
      ],
    ],
    [0.15, 0.6, ['gpt-4o-mini-search-preview']],
    [3, 12, ['computer-use-preview']],
    [10, 30, ['gpt-4-1106-vision-preview', 'gpt-4-vision-preview']],
    [30, 60, ['gpt-4', 'gpt-4-0314']],
    [60, 120, ['gpt-4-32k-0314', 'gpt-4-32k-0613']],
    [
      2,
      8,
      [
        'gpt-4.1',
        'o3',
        'o3-2025-04-16',
        'o4-mini-deep-research',
        'o4-mini-deep-research-2025-06-26',
      ],
    ],
    [0.5, 1.5, ['gpt-3.5-turbo']],
    [1.5, 2, ['gpt-3.5-turbo-0301', 'gpt-3.5-turbo-instruct', 'gpt-3.5-turbo-instruct-0914']],
    [3, 4, ['gpt-3.5-turbo-16k', 'gpt-3.5-turbo-16k-0613']],
    [1.1, 4.4, ['o4-mini']],
    [150, 600, ['o1-pro', 'o1-pro-2025-03-19']],
    [20, 80, ['o3-pro', 'o3-pro-2025-06-10']],
    [10, 40, ['o3-deep-research', 'o3-deep-research-2025-06-26']],
    [0.4, 0.4, ['babbage-002']],
    [2, 2, ['davinci-002']],
    [1.5, 6, ['codex-mini-latest']],
    [0.5, 2, ['gpt-5-codex-mini']],
    [5, 30, ['chat-latest']],
    [
      1.25,
      10,
      [
        'gpt-5',
        'gpt-5-chat-latest',
        'gpt-5-chat',
        'gpt-5.1-chat-latest',
        'gpt-5-search-api',
        'gpt-5-search-api-2025-10-14',
      ],
    ],
    [0.05, 0.4, ['gpt-5-nano']],
    [0.25, 2, ['gpt-5-mini']],
    [1.75, 14, ['gpt-5.2-chat-latest', 'gpt-5.3-chat-latest', 'gpt-5.3-codex']],
    [21, 168, ['gpt-5.2-pro']],
    [0.75, 4.5, ['gpt-5.4-mini', 'gpt-5.4-mini-2026-03-17']],
    [0.2, 1.25, ['gpt-5.4-nano', 'gpt-5.4-nano-2026-03-17']],
    [5, 20, ['gpt-4o-realtime-preview-2024-10-01']],
    [4, 16, ['gpt-realtime-1.5', 'gpt-realtime-2025-08-28']],
    [4, 24, ['gpt-realtime-2']],
  ] as const)('returns $%s input and $%s output for %j', (input, output, models) => {
    for (const model of models) {
      expect(getModelPricing('openai', model), model).toMatchObject({
        input: input / 1e6,
        output: output / 1e6,
      });
    }
  });

  it.each([
    [2.5, 15, 5, 22.5, ['gpt-5.4', 'gpt-5.4-2026-03-05']],
    [30, 180, 60, 270, ['gpt-5.4-pro', 'gpt-5.4-pro-2026-03-05', 'gpt-5.5-pro']],
    [5, 30, 10, 45, ['gpt-5.5', 'gpt-5.5-2026-04-23']],
    [4, 20, 8, 30, ['gpt-5.6', 'gpt-5.6-sol']],
    [2, 12, 4, 18, ['gpt-5.6-terra']],
    [0.2, 1.2, 0.4, 1.8, ['gpt-5.6-luna']],
    [2, 10, 4, 15, ['gpt-6.1-sol', 'gpt-6.2-sol']],
    [8, 40, 16, 60, ['gpt-6.2-astra', 'gpt-6.3-astra']],
    [10, 50, 20, 75, ['gpt-6-astra']],
    [1, 5, 2, 7.5, ['gpt-6.1-terra']],
    [0.1, 0.5, 0.2, 0.75, ['gpt-6-luna']],
  ] as const)(
    'returns %s/%s and %s/%s above 272K for %j',
    (input, output, longInput, longOutput, models) => {
      for (const model of models) {
        expect(getModelPricing('openai', model), model).toEqual({
          input: input / 1e6,
          output: output / 1e6,
          longContext: { threshold: 272_000, input: longInput / 1e6, output: longOutput / 1e6 },
        });
      }
    },
  );
});

describe('historical audio charges', () => {
  it.each(['gpt-4o-mini-tts', 'gpt-4o-mini-tts-2025-03-20', 'gpt-4o-mini-tts-2025-12-15'])(
    'prices text input and audio output for %s',
    (model) => {
      const usage = {
        input_tokens: 1000,
        output_tokens: 500,
        output_tokens_details: { audio_tokens: 500 },
      };
      expect(calculateOpenAIUsageCost(model, {}, usage)).toBeCloseTo(0.0066, 10);
    },
  );
});

it.each([
  ['requests', true],
  ['insufficient_quota', false],
] as const)('preserves the SDK rate-limit classification for %s', (type, retryable) => {
  const error = new OpenAI.APIError(
    429,
    { type, message: 'Please try later' },
    undefined,
    new Headers(),
  );
  expect(isProviderResponseRateLimited(failApiCall(error), undefined)).toBe(retryable);
});

it('returns no cost for a usage count that is not a number', () => {
  // The endpoint controls this value, and comparing it with a long-context threshold throws.
  const usage = { prompt_tokens: { valueOf: 1, toString: 1 }, completion_tokens: 5 };
  expect(calculateSafeOpenAICost('gpt-6.2-astra', {}, { usage })).toBeUndefined();
});

it('keeps chat-latest at its catalog rates for normal and long prompts', () => {
  expect(OPENAI_CHAT_MODELS.some((model) => model.id === 'chat-latest')).toBe(true);
  for (const [input, output] of [
    [1000, 500],
    [300_000, 1000],
  ] as const) {
    expect(calculateOpenAICost('chat-latest', {}, input, output)).toBeCloseTo(
      (input * 5 + output * 30) / 1e6,
      10,
    );
  }
});
