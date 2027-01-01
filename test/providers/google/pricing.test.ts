import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../../src/cache';
import { AIStudioChatProvider } from '../../../src/providers/google/ai.studio';
import { calculateGoogleCost } from '../../../src/providers/google/util';
import { VertexChatProvider } from '../../../src/providers/google/vertex';
import { mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';

import type { GoogleProviderConfig } from '../../../src/providers/google/types';

const http = mockHttp('GOOGLE_');
const lite = 'gemini-3.5-flash-lite';
const flash = 'gemini-3.5-flash';
const firstFullPriceDay = Date.UTC(2027, 0, 1);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 1) });
  return mockProcessEnv({}, { clearPrefixes: ['VERTEX_', 'GEMINI_', 'PALM_'] });
});
afterEach(() => vi.useRealTimers());

function studio(model: string, config: GoogleProviderConfig = {}) {
  return new AIStudioChatProvider(model, { config: { apiKey: 'key', ...config } });
}

function vertex(model: string, config: GoogleProviderConfig = {}) {
  return new VertexChatProvider(model, { config: { apiKey: 'key', region: 'global', ...config } });
}

const providers = { studio, vertex };
type Provider = AIStudioChatProvider | VertexChatProvider;

async function send(
  provider: Provider,
  usageMetadata: object,
  promptConfig: GoogleProviderConfig = {},
  headers?: Record<string, string>,
) {
  http.mockResolvedValueOnce(
    Response.json(
      {
        candidates: [{ content: { parts: [{ text: 'answer' }] } }],
        usageMetadata,
      },
      { headers },
    ),
  );
  const result = await withCacheEnabled(false, () =>
    provider.callApi('hi', {
      prompt: { raw: 'hi', label: 'hi', config: promptConfig },
      vars: {},
    }),
  );
  expect(result.output).toBe('answer');
  return result;
}

async function cost(provider: Provider, usage: object) {
  return (await send(provider, usage)).cost;
}

function tokens(
  promptTokenCount: number,
  candidatesTokenCount: number,
  cachedContentTokenCount = 0,
) {
  return { promptTokenCount, candidatesTokenCount, cachedContentTokenCount };
}

function details(modality: string, tokenCount: number) {
  return { modality, tokenCount };
}

const text = tokens(1000, 500);
const cachedText = tokens(1000, 500, 400);
const cachedAudio = {
  ...tokens(1000, 500, 500),
  promptTokensDetails: [details('TEXT', 600), details('AUDIO', 400)],
  cacheTokensDetails: [details('TEXT', 200), details('AUDIO', 300)],
};
const inputOnly = tokens(1_000_000, 0);
const outputOnly = tokens(0, 1_000_000);
const cachedOnly = tokens(1_000_000, 0, 1_000_000);
const audioOnly = { ...inputOnly, promptTokensDetails: [details('AUDIO', 1_000_000)] };
const cachedAudioOnly = { ...audioOnly, cachedContentTokenCount: 1_000_000 };

describe('Gemini response pricing', () => {
  it.each([{ promptTokenCount: 100 }, { candidatesTokenCount: 100 }, {}])(
    'leaves cost unknown for incomplete usage %j',
    async (usage) => {
      expect(await cost(studio(flash), usage)).toBeUndefined();
    },
  );

  it.each([
    'gemini-future',
    'gemini-3.8-flash-cyber',
    'gemma',
    // Shutdown models with no retained historical price.
    'gemini-2.5-pro-preview-05-06',
    'gemini-2.5-pro-preview-06-05',
    'gemini-2.5-flash-preview-05-20',
    'gemini-2.5-flash-preview-09-2025',
    'gemini-2.5-flash-lite-preview-09-2025',
    'gemini-2.5-flash-lite-preview-06-17',
    'gemini-2.0-pro',
    'gemini-2.0-flash-exp',
    'gemini-2.0-flash-thinking-exp',
    'gemini-2.0-flash-lite-preview-02-05',
    'gemini-robotics-er-1.5-preview',
  ])('leaves native %s unpriced', async (model) => {
    expect(await cost(studio(model), text)).toBeUndefined();
  });

  it.each([
    ['gemini-pro', 0.5, 1.5],
    ['gemini-2.0-flash', 0.1, 0.4],
    ['gemini-2.5-flash', 0.3, 2.5],
    ['gemini-3.1-flash-lite-preview', 0.25, 1.5],
    ['gemini-3.1-flash-lite', 0.25, 1.5],
    [flash, 1.5, 9],
    [lite, 0.3, 2.5],
    ['gemini-flash-lite-latest', 0.3, 2.5],
    ['gemini-robotics-er-2-preview', 2, 10],
    ['gemini-robotics-er-2-streaming-preview', 2, 10],
  ] as const)('prices input and output separately on %s', async (model, input, output) => {
    const provider = studio(model);
    expect(await cost(provider, inputOnly)).toBeCloseTo(input, 12);
    expect(await cost(provider, outputOnly)).toBeCloseTo(output, 12);
  });

  it('charges for ER 1.6 audio and ER 2 cached input', async () => {
    const robotics = studio('gemini-robotics-er-1.6-preview');
    expect(await cost(robotics, audioOnly)).toBeCloseTo(2, 12);
    expect(await cost(robotics, outputOnly)).toBeCloseTo(5, 12);
    expect(await cost(studio('gemini-robotics-er-2-preview'), cachedOnly)).toBeCloseTo(0.2, 12);
  });

  it.each([
    ['gemini-3.1-pro-preview', 200_000, 0.412, 0.818004],
    ['gemini-3.1-pro-preview-customtools', 200_000, 0.412, 0.818004],
    ['gemini-3-pro-preview', 200_000, 0.412, 0.818004],
    ['gemini-pro-latest', 200_000, 0.412, 0.818004],
    ['gemini-2.5-pro', 200_000, 0.26, 0.5150025],
    ['gemini-1.5-pro', 128_000, 0.165, 0.3300025],
    ['gemini-1.5-flash', 128_000, 0.0099, 0.01980015],
    ['gemini-1.5-flash-8b', 128_000, 0.00495, 0.009900075],
  ] as const)('switches %s rates above %i prompt tokens', async (model, limit, short, long) => {
    const provider = studio(model);
    expect(await cost(provider, tokens(limit, 1000))).toBeCloseTo(short, 12);
    expect(await cost(provider, tokens(limit + 1, 1000))).toBeCloseTo(long, 12);
  });

  it('retains a flat 3.5 Flash rate for long prompts', async () => {
    expect(await cost(studio(flash), tokens(250_000, 50_000))).toBeCloseTo(0.825, 12);
  });

  it.each(['gemini-3.1-pro-preview', 'gemini-3.1-pro-preview-customtools', 'gemini-pro-latest'])(
    'prices %s cached context on both sides of the threshold in Priority and Flex',
    async (model) => {
      const priority = studio(model, { passthrough: { serviceTier: 'priority' } });
      const flex = studio(model, { passthrough: { service_tier: 'flex' } });
      const short = tokens(100_000, 100_000, 10_000);
      const long = tokens(250_001, 1000, 1000);
      expect(await cost(priority, short)).toBeCloseTo(2.4876, 12);
      expect(await cost(priority, long)).toBeCloseTo(1.8259272, 12);
      expect(await cost(flex, short)).toBeCloseTo(0.692, 12);
      expect(await cost(flex, long)).toBeCloseTo(0.507402, 12);
    },
  );

  it('uses Flex pricing for Gemini 3 Flash preview', async () => {
    expect(
      await cost(
        studio('gemini-3-flash-preview', { service_tier: 'flex' }),
        tokens(1_000_000, 1_000_000),
      ),
    ).toBeCloseTo(1.75, 12);
  });
});

describe('tier selection', () => {
  it.each([
    ['SERVICE_TIER_STANDARD', 'standard', 0.00055],
    ['SERVICE_TIER_PRIORITY', 'priority', 0.00099],
    ['SERVICE_TIER_FLEX', 'flex', 0.000275],
    ['custom', 'custom', 0.00055],
  ] as const)('requests and prices Studio tier %s', async (configured, wire, expected) => {
    const price = await cost(
      studio(lite, { passthrough: { service_tier: configured } }),
      tokens(1000, 100),
    );
    const request = await http.mock.lastCall![0].json();
    expect(request.service_tier).toBe(wire);
    expect(price).toBeCloseTo(expected, 12);
  });

  it.each([
    ['ON_DEMAND_PRIORITY', 'priority', 0.00099],
    ['ON_DEMAND_FLEX', 'flex', 0.000275],
    ['ON_DEMAND', 'standard', 0.00055],
    ['TRAFFIC_TYPE_UNSPECIFIED', undefined, 0.00099],
    ['PROVISIONED_THROUGHPUT', undefined, 0.00099],
    ['FUTURE_TRAFFIC_CLASS', undefined, 0.00099],
    [undefined, 'flex', 0.000275],
  ] as const)(
    'uses Vertex traffic %s ahead of legacy billing metadata',
    async (trafficType, serviceTier, expected) => {
      const result = await send(vertex(lite, { service_tier: 'priority' }), {
        ...tokens(1000, 100),
        trafficType,
        service_tier: 'SERVICE_TIER_FLEX',
      });
      expect(result.metadata?.serviceTier).toBe(serviceTier);
      expect(result.cost).toBeCloseTo(expected, 12);
    },
  );

  it('prefers the Studio header when both metadata fields disagree', async () => {
    const result = await send(
      studio(lite, { service_tier: 'priority' }),
      {
        ...tokens(1000, 100),
        trafficType: 'ON_DEMAND_FLEX',
        serviceTier: 'SERVICE_TIER_PRIORITY',
      },
      {},
      { 'X-Gemini-Service-Tier': 'standard' },
    );
    expect(result.metadata?.serviceTier).toBe('standard');
    expect(result.cost).toBeCloseTo(0.00055, 12);
  });

  it('uses the Studio service tier from metadata despite a Vertex traffic label', async () => {
    const result = await send(studio(lite, { service_tier: 'priority' }), {
      ...tokens(1000, 100),
      service_tier: 'SERVICE_TIER_FLEX',
      trafficType: 'ON_DEMAND',
    });
    expect(result.metadata?.serviceTier).toBe('flex');
    expect(result.cost).toBeCloseTo(0.000275, 12);
  });

  it('charges the legacy Vertex serviceTier on a downgraded request', async () => {
    const result = await send(vertex(lite, { service_tier: 'priority' }), {
      ...tokens(1000, 100),
      serviceTier: 'SERVICE_TIER_STANDARD',
    });
    expect(result.metadata?.serviceTier).toBe('standard');
    expect(result.cost).toBeCloseTo(0.00055, 12);
  });
});

describe('introductory rates', () => {
  it.each(['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-flash-latest'])(
    'ends the discount on %s at the start of 2027',
    async (model) => {
      const standard = studio(model);
      const flex = studio(model, { service_tier: 'flex' });
      const priority = studio(model, { service_tier: 'priority' });
      vi.setSystemTime(firstFullPriceDay - 1);
      expect(await cost(standard, text)).toBeCloseTo(0.002625, 12);
      expect(await cost(standard, cachedText)).toBeCloseTo(0.002355, 12);
      expect(await cost(flex, cachedText)).toBeCloseTo(0.0011775, 12);
      expect(await cost(priority, cachedText)).toBeCloseTo(0.004239, 12);
      vi.setSystemTime(firstFullPriceDay);
      expect(await cost(standard, text)).toBeCloseTo(0.00525, 12);
      expect(await cost(priority, cachedText)).toBeCloseTo(0.008478, 12);
    },
  );

  it('combines the expiry with the EU premium on cached 3.8 Flash', async () => {
    const provider = vertex('gemini-3.8-flash', { region: 'eu' });
    vi.setSystemTime(firstFullPriceDay - 1);
    expect(await cost(provider, cachedText)).toBeCloseTo(0.0025905, 12);
    vi.setSystemTime(firstFullPriceDay);
    expect(await cost(provider, cachedText)).toBeCloseTo(0.005181, 12);
  });

  it.each([
    ['gemini-3.8-flash-tts', 2026, 0.00275, 0.001375, 0.00495],
    ['gemini-3.8-flash-tts', 2027, 0.0055, 0.00275, 0.0099],
    ['gemini-3.8-flash-lite-tts', 2026, 0.002, 0.001, 0.0036],
    ['gemini-3.8-flash-lite-tts', 2027, 0.004, 0.002, 0.0072],
  ] as const)(
    'prices %s audio output at %i rates',
    async (model, year, standard, flex, priority) => {
      vi.setSystemTime(year === 2026 ? firstFullPriceDay - 1 : firstFullPriceDay);
      const audio = { ...tokens(1000, 250), candidatesTokensDetails: [details('AUDIO', 250)] };
      expect(await cost(studio(model), audio)).toBeCloseTo(standard, 12);
      expect(await cost(studio(model, { service_tier: 'flex' }), audio)).toBeCloseTo(flex, 12);
      expect(await cost(studio(model, { service_tier: 'priority' }), audio)).toBeCloseTo(
        priority,
        12,
      );
      expect(await cost(vertex(model), audio)).toBeCloseTo(standard, 12);
    },
  );

  it.each([
    ['gemini-3.1-flash-tts-preview', 1, 20],
    ['gemini-2.5-pro-preview-tts', 1, 20],
    ['gemini-2.5-flash-preview-tts', 0.5, 10],
  ] as const)(
    'keeps flat TTS rates on %s with short and long prompts',
    async (model, input, output) => {
      const provider = studio(model);
      const tts = (count: number) => ({
        ...tokens(count, 100),
        candidatesTokensDetails: [details('AUDIO', 100)],
      });
      expect(await cost(provider, tts(1000))).toBeCloseTo((1000 * input + 100 * output) / 1e6, 12);
      expect(await cost(provider, tts(250_001))).toBeCloseTo(
        (250_001 * input + 100 * output) / 1e6,
        12,
      );
    },
  );
});

describe('Vertex regional rates', () => {
  it.each([
    ['gemini-3.8-flash', 'us', 0.0028875],
    ['gemini-3.7-flash', 'us', 0.0028875],
    ['gemini-3.6-flash', 'eu', 0.0028875],
    ['gemini-flash-latest', 'eu', 0.0028875],
    ['gemini-flash-lite-latest', 'us', 0.001705],
    [lite, 'us-central1', 0.001705],
    [lite, 'europe-west1', 0.001705],
    [flash, 'us', 0.0066],
    ['gemini-3.1-flash-lite', 'global', 0.001],
    ['gemini-3.1-flash-lite', 'us', 0.0011],
    ['gemini-2.5-flash', 'global', 0.00155],
    ['gemini-2.0-flash', 'global', 0.00045],
  ] as const)('prices %s on the %s endpoint', async (model, region, expected) => {
    expect(await cost(vertex(model, { region }), text)).toBeCloseTo(expected, 12);
  });

  it.each([
    ['vertex', 'eu', 'global', 0.0825],
    ['vertex', 'global', 'eu', 0.075],
    ['studio', 'eu', 'global', 0.08],
  ] as const)(
    'charges %s for the provider region %s with a competing prompt region %s',
    async (service, region, promptRegion, expected) => {
      const result = await send(
        providers[service](flash, { region, service_tier: 'priority' }),
        { ...cachedOnly, serviceTier: 'SERVICE_TIER_PRIORITY' },
        { region: promptRegion },
        { 'X-Gemini-Service-Tier': 'SERVICE_TIER_FLEX' },
      );
      expect(result.cost).toBeCloseTo(expected, 12);
    },
  );

  it('charges a single regional premium for mixed cached media', async () => {
    const usage = {
      ...tokens(1000, 500, 400),
      promptTokensDetails: [details('AUDIO', 200), details('IMAGE', 100)],
      cacheTokensDetails: [details('AUDIO', 100), details('IMAGE', 100)],
    };
    const provider = vertex(lite, { region: 'eu', service_tier: 'priority' });
    expect(await cost(provider, usage)).toBeCloseTo(
      (600 * 0.594 + 400 * 0.0594 + 500 * 4.95) / 1e6,
      12,
    );
  });
});

describe('cache and modality rates', () => {
  it.each([
    ['AUDIO', 0.000536],
    ['IMAGE', 0.000165],
  ] as const)(
    'bills the cached %s beyond the 200 text tokens when the breakdown is absent',
    async (modality, expected) => {
      const usage = {
        ...tokens(1000, 0, 500),
        promptTokensDetails: [details('TEXT', 200), details(modality, 800)],
      };
      expect(await cost(studio('gemini-2.5-flash'), usage)).toBeCloseTo(expected, 12);
    },
  );

  it.each([
    ['studio', flash, 'global', 'flex', 0.75, 0.08, 4.5],
    ['vertex', flash, 'global', 'flex', 0.75, 0.075, 4.5],
    ['vertex', flash, 'us-central1', 'flex', 0.825, 0.0825, 4.95],
    ['studio', lite, 'global', 'priority', 0.54, 0.05, 4.5],
    ['studio', lite, 'global', 'flex', 0.15, 0.02, 1.25],
    ['vertex', lite, 'global', 'priority', 0.54, 0.054, 4.5],
    ['vertex', lite, 'global', 'flex', 0.15, 0.015, 1.25],
    ['vertex', lite, 'us-central1', 'priority', 0.594, 0.0594, 4.95],
    ['vertex', lite, 'us-central1', 'flex', 0.165, 0.0165, 1.375],
    ['studio', 'gemini-flash-lite-latest', 'global', 'priority', 0.54, 0.05, 4.5],
    ['studio', 'gemini-flash-lite-latest', 'global', 'flex', 0.15, 0.02, 1.25],
    ['vertex', 'gemini-flash-lite-latest', 'global', 'flex', 0.15, 0.015, 1.25],
  ] as const)(
    'bills %s %s audio, cache and output in %s at %s',
    async (service, model, region, service_tier, inputRate, cacheRate, outputRate) => {
      const provider = providers[service](model, { region, passthrough: { service_tier } });
      expect(await cost(provider, audioOnly)).toBeCloseTo(inputRate, 12);
      expect(await cost(provider, cachedOnly)).toBeCloseTo(cacheRate, 12);
      expect(await cost(provider, cachedAudioOnly)).toBeCloseTo(cacheRate, 12);
      expect(await cost(provider, outputOnly)).toBeCloseTo(outputRate, 12);
    },
  );

  it.each([
    ['studio', 'gemini-3.1-flash-lite', 'standard', 0.5, 0.05],
    ['studio', 'gemini-3.1-flash-lite', 'priority', 0.9, 0.09],
    ['studio', 'gemini-3.1-flash-lite', 'flex', 0.25, 0.025],
    ['vertex', 'gemini-3.1-flash-lite', 'priority', 0.9, 0.09],
    ['vertex', 'gemini-3.1-flash-lite', 'flex', 0.25, 0.025],
    ['studio', 'gemini-3-flash-preview', 'standard', 1, 0.1],
    ['studio', 'gemini-2.5-flash', 'standard', 1, 0.1],
    ['studio', 'gemini-2.5-flash-lite', 'standard', 0.3, 0.03],
    ['studio', 'gemini-2.0-flash-001', 'standard', 0.7, 0.175],
  ] as const)(
    'uses separate %s %s audio rates at %s',
    async (service, model, service_tier, fresh, cached) => {
      const provider = providers[service](model, { service_tier });
      expect(await cost(provider, audioOnly)).toBeCloseTo(fresh, 12);
      expect(await cost(provider, cachedAudioOnly)).toBeCloseTo(cached, 12);
    },
  );

  it.each([
    ['studio', flash, 'global', 'standard', 0.005325],
    ['vertex', flash, 'eu', 'standard', 0.0058575],
    ['vertex', flash, 'eu', 'priority', 0.0105435],
    ['studio', 'gemini-3.6-flash', 'global', 'priority', 0.0041175],
    ['studio', 'gemini-3.6-flash', 'global', 'flex', 0.00114375],
    ['studio', 'gemini-flash-latest', 'global', 'standard', 0.0022875],
    ['studio', 'gemini-flash-lite-latest', 'global', 'standard', 0.001415],
    ['studio', 'gemini-3.1-flash-lite', 'global', 'standard', 0.00092],
    ['studio', 'gemini-3.1-flash-lite', 'global', 'priority', 0.001656],
    ['studio', 'gemini-3.1-flash-lite', 'global', 'flex', 0.00046],
    ['studio', 'gemini-2.0-flash-001', 'global', 'standard', 0.0003675],
  ] as const)(
    'charges %s %s mixed cached audio and text in %s at passthrough tier %s',
    async (service, model, region, service_tier, expected) => {
      const provider = providers[service](model, {
        region,
        service_tier: 'priority',
        passthrough: { service_tier },
      });
      expect(await cost(provider, cachedAudio)).toBeCloseTo(expected, 12);
    },
  );
});

describe('configured prices', () => {
  const allRates = {
    inputCost: 0.02,
    outputCost: 0.03,
    audioInputCost: 0.04,
    audioOutputCost: 0.05,
    imageInputCost: 0.06,
    videoOutputCost: 0.07,
  };
  const mixed = {
    ...tokens(600, 500, 150),
    promptTokensDetails: [details('AUDIO', 100), details('IMAGE', 300)],
    candidatesTokensDetails: [details('AUDIO', 150), details('VIDEO', 250)],
    cacheTokensDetails: [details('AUDIO', 50), details('IMAGE', 50)],
  };

  it.each([
    [{ cost: 0.01 }, 11],
    [{ cost: 0.01, inputCost: 0.02, outputCost: 0.03 }, 27],
    [{ cost: 0.01, ...allRates }, 54],
  ] as const)(
    'uses the most specific configured rate for each token class (%j)',
    async (overrides, expected) => {
      const config = { ...overrides, region: 'eu', service_tier: 'priority' as const };
      const model = 'gemini-3.6-flash';
      expect(await cost(studio(model, config), mixed)).toBeCloseTo(expected, 12);
      const provider = vertex(model, config);
      expect(await cost(provider, { ...mixed, trafficType: 'ON_DEMAND_FLEX' })).toBeCloseTo(
        expected,
        12,
      );
    },
  );

  it.each([
    [{ cost: 0 }, 0],
    [{ inputCost: 0 }, 0.00025],
  ] as const)('keeps zero prices on a Vertex downgrade (%j)', async (overrides, expected) => {
    const provider = vertex(lite, { service_tier: 'priority', ...overrides });
    const usage = { ...tokens(1000, 100, 100), trafficType: 'ON_DEMAND' };
    expect(await cost(provider, usage)).toBeCloseTo(expected, 12);
  });

  it.each([
    [{ cost: 1e-6 }, 0.0015],
    [{ inputCost: 2e-6 }, 0.003375],
    [{ outputCost: 4e-6 }, 0.00233],
  ] as const)(
    'charges the regional premium only on catalog prices (%j)',
    async (overrides, expected) => {
      expect(await cost(vertex(lite, { region: 'us', ...overrides }), text)).toBeCloseTo(
        expected,
        12,
      );
    },
  );

  it('keeps an audio override while applying the US premium to text', async () => {
    const provider = vertex(flash, { region: 'us', audioInputCost: 4e-6 });
    const usage = { ...text, promptTokensDetails: [details('AUDIO', 400)] };
    expect(await cost(provider, usage)).toBeCloseTo((600 * 1.65 + 400 * 4 + 500 * 9.9) / 1e6, 12);
  });

  it.each([
    ['priority', 0.416],
    ['flex', 0.26],
  ] as const)(
    'honors partial zero and positive overrides with cached media at %s',
    async (service_tier, expected) => {
      const provider = studio('gemini-3.1-flash-lite', {
        service_tier,
        imageInputCost: 0,
        outputCost: 2e-6,
      });
      const usage = {
        ...tokens(1_000_000, 100_000, 700_000),
        promptTokensDetails: [details('AUDIO', 400_000), details('IMAGE', 200_000)],
        cacheTokensDetails: [details('AUDIO', 200_000), details('IMAGE', 100_000)],
      };
      expect(await cost(provider, usage)).toBeCloseTo(expected, 12);
    },
  );

  it('honors directional rates for long context and historical Vertex prices', async () => {
    const config = { inputCost: 0.001, outputCost: 0.003 };
    expect(await cost(studio('gemini-2.5-pro', config), tokens(250_000, 50_000))).toBeCloseTo(
      400,
      12,
    );
    expect(await cost(vertex('gemini-2.0-flash', config), tokens(10_000, 5000))).toBeCloseTo(
      25,
      12,
    );
  });
});

it('prices Omni input, text and video output separately', () => {
  const model = 'gemini-omni-flash-preview';
  expect(calculateGoogleCost(model, {}, 1_000_000, 0)).toBeCloseTo(1.5, 12);
  expect(calculateGoogleCost(model, {}, 0, 1_000_000)).toBeCloseTo(9, 12);
  expect(calculateGoogleCost(model, {}, 1000, 600, false, 0, 0, 500)).toBeCloseTo(
    (1000 * 1.5 + 100 * 9 + 500 * 17.5) / 1e6,
    12,
  );
});
