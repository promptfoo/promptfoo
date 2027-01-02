import { describe, expect, it } from 'vitest';
import {
  calculateObservableOpenAIToolCost,
  calculateOpenAIUsageCost,
  extractOpenAIBillingUsage,
  getBedrockGptInferenceProfile,
  type OpenAIProcessingTier,
} from '../../../src/providers/openai/billing';
import {
  getOpenAICompletionTokenDetails,
  getTokenUsage,
  HEALTHCARE_BASE_MODELS,
} from '../../../src/providers/openai/util';

function catalogCost(
  model: string,
  usage: unknown,
  options?: Parameters<typeof calculateOpenAIUsageCost>[3],
) {
  return calculateOpenAIUsageCost(model, {}, usage, options);
}

const mixedCache = {
  input_tokens: 2000,
  output_tokens: 1000,
  input_tokens_details: { cached_tokens: 500, cache_write_tokens: 250 },
};
const chatUsage = {
  prompt_tokens: 2000,
  completion_tokens: 1000,
  prompt_tokens_details: { cached_tokens: 500 },
};
const inputRate = { inputCost: 2 / 1e6 };
const outputRate = { outputCost: 3 / 1e6 };
const rates = { ...inputRate, ...outputRate };
const flatRate = { cost: 2 / 1e6 };
const native = 'https://api.openai.com/v1';
const eu = 'https://eu.api.openai.com/v1';
const us = 'https://us.api.openai.com/v1';
const gateway = 'https://gateway.example/v1';

// The short request has 200K regular, 60K read, 12K written and 1K output tokens.
// One extra regular token moves the whole request to long-context prices.
const short = {
  input_tokens: 272_000,
  input_tokens_details: { cached_tokens: 60_000, cache_write_tokens: 12_000 },
  output_tokens: 1000,
};
const long = { ...short, input_tokens: 272_001 };

describe('native trusted-access models', () => {
  const blue = 'gpt-daybreak-blue-latest';
  const red = 'gpt-daybreak-red-latest';
  const options = { apiUrl: native };
  it.each([
    [blue, 0.02645],
    [red, 0.09515625],
    ['gpt-5.6-cyber', 0.09515625],
    ['gpt-6-cyber', 0.13225],
    ['gpt-6.2-cyber', 0.2635],
  ] as const)(
    'requires native standard processing and a complete token breakdown for %s',
    (model, cost) => {
      for (const serviceTier of [undefined, null, 'default', 'standard']) {
        expect(catalogCost(model, mixedCache, { ...options, serviceTier })).toBeCloseTo(cost, 10);
      }
      expect(
        catalogCost(model, mixedCache, { apiUrl: 'https://mtls.api.openai.com./v1' }),
      ).toBeCloseTo(cost, 10);
      for (const serviceTier of ['auto', 'batch', 'flex', 'priority', 'fast', 'future-tier']) {
        expect(catalogCost(model, short, { ...options, serviceTier }), serviceTier).toBeUndefined();
      }
      for (const apiUrl of [
        undefined,
        eu,
        us,
        gateway,
        'https://api.openai.com.example/v1',
        'https://gateway.example/api.openai.com',
      ]) {
        expect(catalogCost(model, short, { apiUrl }), apiUrl).toBeUndefined();
      }
      const audio = {
        ...mixedCache,
        input_tokens_details: { ...mixedCache.input_tokens_details, audio_tokens: 10 },
      };
      for (const usage of [
        undefined,
        chatUsage,
        audio,
        { ...mixedCache, audio_input_tokens: 10 },
      ]) {
        expect(catalogCost(model, usage, options)).toBeUndefined();
      }
      expect(catalogCost(model, short, { ...options, regionalProcessing: true })).toBeUndefined();
      expect(catalogCost(model, short, { ...options, cachedResponse: true })).toBe(0);
    },
  );

  it.each([
    ['gpt-6-cyber', 4.52, 9.59004],
    ['gpt-6.2-cyber', 8.92, 18.94008],
  ] as const)(
    'prices %s cache writes and reads across the context threshold',
    (model, at, above) => {
      const longWith12hWrites = {
        ...long,
        input_tokens_details: {
          ...long.input_tokens_details,
          cache_write_tokens_details: { ttl_12h_tokens: 12_000 },
        },
      };
      expect(catalogCost(model, short, options)).toBeCloseTo(at, 10);
      expect(catalogCost(model, longWith12hWrites, options)).toBeCloseTo(above, 10);
      expect(
        catalogCost(model, longWith12hWrites, { provider: 'bedrock', region: 'us-east-1' }),
      ).toBeUndefined();
    },
  );

  it.each([
    ['gpt-5.6-cyber', 272000, 3.47015625],
    ['gpt-rosalind-research', 2000, 0.03275],
    ['gpt-rosalind-discovery', 2000, 0.03275],
  ] as const)('prices %s with %s input tokens and reported writes', (model, input_tokens, cost) => {
    expect(catalogCost(model, { ...mixedCache, input_tokens }, options)).toBeCloseTo(cost, 10);
  });
  it('allows zero input prices on native requests and complete overrides outside catalog scope', () => {
    const freeInput = { inputCost: 0 };
    const proxy = { apiUrl: gateway, serviceTier: 'flex' };
    expect(
      calculateOpenAIUsageCost(red, freeInput, mixedCache, { ...options, serviceTier: 'standard' }),
    ).toBeCloseTo(0.075, 10);
    expect(calculateOpenAIUsageCost(red, freeInput, mixedCache, proxy)).toBeUndefined();
    expect(calculateOpenAIUsageCost(red, rates, mixedCache, proxy)).toBeCloseTo(0.007, 10);
    expect(calculateOpenAIUsageCost(blue, { cost: 0 }, mixedCache, proxy)).toBe(0);
  });

  it('requires an exact alias and a known platform', () => {
    for (const model of [`openai/${blue}`, `bedrock:${blue}`, `${red}-custom`]) {
      expect(catalogCost(model, short, options), model).toBeUndefined();
    }
  });
});

describe('cache-write model catalogs', () => {
  const regionalImage = {
    ...short,
    input_tokens_details: {
      ...short.input_tokens_details,
      image_tokens: 600,
      cached_tokens_details: { text_tokens: 59_600, image_tokens: 400 },
    },
  };
  // USD totals from the rates in site/docs/providers/openai.md.
  it.each([
    ['gpt-6.1-sol', 0.4906, 0.443502, 1.774008],
    ['gpt-6-astra', 2.486, 2.24751, 8.99004],
    ['gpt-6-sol', 0.4972, 0.449502, 1.798008],
    ['gpt-6-luna', 0.02486, 0.0224751, 0.0899004],
    ['gpt-5.6', 0.9944, 0.899004, 3.596016],
    ['gpt-5.6-sol', 0.9944, 0.899004, 3.596016],
    ['gpt-5.6-terra', 0.4994, 0.451002, 1.804008],
    ['gpt-5.6-luna', 0.04994, 0.0451002, 0.1804008],
  ] as const)(
    'bills %s at 272K with regional image input and above it on Flex and Priority',
    (model, regional, flex, priority) => {
      const missingWrites = { ...mixedCache, input_tokens_details: { cached_tokens: 500 } };
      expect(catalogCost(model, missingWrites)).toBeUndefined();
      expect(catalogCost(model, regionalImage, { apiUrl: eu })).toBeCloseTo(regional, 10);
      expect(catalogCost(model, long, { serviceTier: 'flex' })).toBeCloseTo(flex, 10);
      expect(catalogCost(model, long, { serviceTier: 'priority' })).toBeCloseTo(priority, 10);
    },
  );

  it('bills fast across the context boundary and discounts long-context writes in batch processing', () => {
    const large = {
      input_tokens: 300_000,
      output_tokens: 1000,
      input_tokens_details: { cached_tokens: 100_000, cache_write_tokens: 50_000 },
    };
    for (const [model, discounted, longDiscounted, fast, longFast] of [
      ['gpt-5.6-terra', 0.227, 0.451002, 0.908, 1.816],
      ['gpt-5.6-luna', 0.0227, 0.0451002, 0.0908, 0.1816],
    ] as const) {
      for (const serviceTier of ['batch', 'flex']) {
        expect(catalogCost(model, short, { serviceTier })).toBeCloseTo(discounted, 10);
        expect(catalogCost(model, long, { serviceTier })).toBeCloseTo(longDiscounted, 10);
      }
      for (const serviceTier of ['fast', 'priority']) {
        expect(catalogCost(model, short, { serviceTier })).toBeCloseTo(fast, 10);
        expect(catalogCost(model, large, { serviceTier })).toBeCloseTo(longFast, 10);
      }
    }
  });

  it('distinguishes missing cache writes from a top-level zero or a custom input price', () => {
    expect(catalogCost('gpt-5.6', chatUsage)).toBeUndefined();
    expect(calculateOpenAIUsageCost('gpt-5.6', inputRate, chatUsage)).toBeCloseTo(0.024, 10);
    expect(catalogCost('gpt-5.6-terra', { ...chatUsage, cache_write_input_tokens: 0 })).toBeCloseTo(
      0.0151,
      10,
    );
  });

  it('requires an exact published GPT-6 ID even when cache-write counts are available', () => {
    for (const variant of ['gpt-6-sol', 'gpt-6-luna', 'gpt-6-astra', 'gpt-6.1-sol']) {
      expect(catalogCost(`${variant}-unpublished`, short), variant).toBeUndefined();
    }
  });
});

describe('Ultrafast', () => {
  const options = { serviceTier: 'ultrafast' };
  const astra = 'gpt-6-astra';
  it('prices both contexts at six times the standard Astra rates', () => {
    expect(catalogCost(astra, short, options)).toBeCloseTo(13.56, 10);
    expect(catalogCost(astra, long, options)).toBeCloseTo(26.97012, 10);
    expect(calculateOpenAIUsageCost(astra, inputRate, chatUsage, options)).toBeCloseTo(0.304, 10);
    expect(catalogCost(astra, chatUsage, { ...options, cachedResponse: true })).toBe(0);
  });

  it('requires explicit prices for models without published Ultrafast rates', () => {
    for (const model of [
      'gpt-5.6-sol',
      'gpt-6.1-terra',
      'gpt-6-sol',
      'gpt-6-luna',
      'gpt-4o',
      'gpt-image-1',
    ]) {
      expect(catalogCost(model, mixedCache, options), model).toBeUndefined();
    }
    expect(calculateOpenAIUsageCost('gpt-6-luna', inputRate, mixedCache, options)).toBeUndefined();
    expect(calculateOpenAIUsageCost('gpt-5.6-sol', rates, mixedCache, options)).toBeCloseTo(
      0.007,
      10,
    );
  });
});

describe('regional pricing', () => {
  it.each(['gov', 'mtls-us', 'mtls-eu', 'eu'])(
    'bills GPT-5.6 on %s at its regional rate, including absolute DNS names',
    (region) => {
      const host = `${region}.api.openai.com`;
      for (const suffix of ['', '.']) {
        expect(
          catalogCost('gpt-5.6', mixedCache, { apiUrl: `https://${host}${suffix}/v1` }),
        ).toBeCloseTo(0.029095, 10);
      }
    },
  );
  it.each([
    ['gpt-5.2', 0.0167125],
    ['gpt-5.4', 0.0207625],
    ['gpt-5.4-2026-03-05', 0.0207625],
    ['gpt-5.4-mini', 0.00622875],
    ['gpt-5.4-mini-2026-03-17', 0.00622875],
    ['gpt-5.4-nano', 0.001716],
    ['gpt-5.4-nano-2026-03-17', 0.001716],
    ['gpt-5.4-pro', 0.264],
    ['gpt-5.4-pro-2026-03-05', 0.264],
    ['gpt-5.5', 0.041525],
    ['gpt-5.5-2026-04-23', 0.041525],
    ['gpt-5.5-pro', 0.264],
    ['gpt-5.5-pro-2026-04-23', 0.264],
  ] as const)('prices %s with the regional uplift starting at GPT-5.4', (model, cost) => {
    expect(
      calculateOpenAIUsageCost(model, { apiHost: 'eu.api.openai.com' }, chatUsage),
    ).toBeCloseTo(cost, 10);
  });

  it('uplifts catalog rates on regional hosts and preserves explicit rates', () => {
    expect(
      calculateOpenAIUsageCost(
        'gpt-6-sol',
        { apiBaseUrl: us },
        { ...chatUsage, prompt_tokens_details: { cached_tokens: 500, cache_write_tokens: 250 } },
      ),
    ).toBeCloseTo(0.0145475, 10);
    expect(catalogCost('gpt-6-luna', mixedCache, { apiUrl: eu })).toBeCloseTo(0.000727375, 10);
    expect(catalogCost('gpt-6.1-sol', mixedCache, { apiUrl: us })).toBeCloseTo(0.0144925, 10);
    expect(
      calculateOpenAIUsageCost('gpt-6.1-sol', inputRate, mixedCache, { apiUrl: eu }),
    ).toBeCloseTo(0.015, 10);
    expect(
      calculateOpenAIUsageCost('gpt-5.6', { apiHost: 'au.api.openai.com' }, mixedCache),
    ).toBeCloseTo(0.02645, 10);
    expect(
      calculateOpenAIUsageCost('gpt-5.6', { apiHost: 'proxy.api.openai.com' }, mixedCache),
    ).toBeCloseTo(0.02645, 10);
  });

  const bedrock = { provider: 'bedrock' };
  it('fills in partial Bedrock rates only for models with a known price', () => {
    expect(calculateOpenAIUsageCost('gpt-6-sol', inputRate, mixedCache, bedrock)).toBeCloseTo(
      0.014,
      10,
    );
    expect(
      calculateOpenAIUsageCost('gpt-6.1-sol-unpublished', inputRate, mixedCache, bedrock),
    ).toBeUndefined();
    expect(calculateOpenAIUsageCost('gpt-6.1-sol', rates, mixedCache, bedrock)).toBeCloseTo(
      0.007,
      10,
    );
  });

  const region = 'us-gov-east-1';
  const gov = { apiUrl: 'https://bedrock-mantle.us-gov-west-1.api.aws/v1' };
  const terra = 'gpt-5.6-terra';
  it.each([terra, 'gpt-5.6-luna'])('declines unsupported Mantle prices for %s', (model) => {
    expect(catalogCost(model, mixedCache, { ...bedrock, region: 'eu-central-1' })).toBeUndefined();
    expect(
      catalogCost(model, mixedCache, { ...bedrock, region: 'us-east-1', serviceTier: 'flex' }),
    ).toBeUndefined();
  });

  it('prices the full ledger at GovCloud Mantle rates on either side of the threshold', () => {
    expect(catalogCost('bedrock:gpt-5.6-terra', short, gov)).toBeCloseTo(0.6129, 10);
    expect(
      calculateOpenAIUsageCost('bedrock:gpt-5.6-terra', { apiBaseUrl: gov.apiUrl }, long),
    ).toBeCloseTo(1.2177054, 10);
    expect(catalogCost('gpt-5.6-luna', long, gov)).toBeCloseTo(0.12177054, 10);
    expect(calculateOpenAIUsageCost(terra, inputRate, mixedCache, gov)).toBeCloseTo(0.0202, 10);
  });

  it('uses the configured or resolved region without a recognized endpoint', () => {
    const proxy = { ...bedrock, apiUrl: gateway, regionalProcessing: true };
    expect(
      calculateOpenAIUsageCost(terra, { region }, short, { ...bedrock, regionalProcessing: true }),
    ).toBeCloseTo(0.6129, 10);
    expect(
      calculateOpenAIUsageCost(terra, { region: 'us-east-1' }, short, { ...proxy, region }),
    ).toBeCloseTo(0.6129, 10);
  });

  it('prefers a recognized endpoint to a configured GovCloud region', () => {
    expect(
      calculateOpenAIUsageCost(terra, { region }, mixedCache, {
        ...bedrock,
        apiUrl: 'https://bedrock-mantle.us-east-1.api.aws/openai/v1',
        regionalProcessing: true,
      }),
    ).toBeCloseTo(0.0167475, 10);
    for (const host of [
      'bedrock-runtime.us-gov-east-1.amazonaws.com',
      'bedrock-runtime.us-gov-west-1.api.aws',
      'bedrock-runtime-fips.us-gov-east-1.amazonaws.com',
    ]) {
      expect(
        calculateOpenAIUsageCost(terra, { region }, mixedCache, {
          ...bedrock,
          apiUrl: `https://${host}/openai/v1`,
          regionalProcessing: true,
        }),
        host,
      ).toBeUndefined();
    }
  });
});

describe('Azure pricing', () => {
  const azure = { provider: 'azure' };
  const model = 'gpt-6-sol';
  const cloudflare = 'https://gateway.ai.cloudflare.com/v1/account/gateway';
  it('requires explicit rates for all used directions on Azure', () => {
    expect(calculateOpenAIUsageCost(model, inputRate, mixedCache, azure)).toBeUndefined();
    expect(calculateOpenAIUsageCost('gpt-6.1-sol', outputRate, mixedCache, azure)).toBeUndefined();
    expect(catalogCost('gpt-6-luna', mixedCache, { provider: 'azure-openai' })).toBeUndefined();
    expect(
      calculateOpenAIUsageCost(model, inputRate, { input_tokens: 1000, output_tokens: 0 }, azure),
    ).toBeCloseTo(0.002, 10);
    expect(calculateOpenAIUsageCost(model, flatRate, mixedCache, azure)).toBeCloseTo(0.006, 10);
    expect(calculateOpenAIUsageCost('gpt-6.1-sol', rates, mixedCache, azure)).toBeCloseTo(
      0.007,
      10,
    );
    expect(
      calculateOpenAIUsageCost(model, rates, mixedCache, { ...azure, cachedResponse: true }),
    ).toBe(0);
  });

  it('recognizes Azure hosts and Cloudflare routes', () => {
    for (const apiHost of ['example.openai.azure.com', 'example.services.ai.azure.com']) {
      expect(calculateOpenAIUsageCost(model, { apiHost }, mixedCache), apiHost).toBeUndefined();
    }
    expect(
      catalogCost(model, mixedCache, {
        apiUrl: `${cloudflare}/azure-openai/resource/deployment`,
      }),
    ).toBeUndefined();
    for (const apiUrl of [
      'https://example.openai.azure.com.invalid/openai/v1',
      'https://example.services.ai.azure.com.invalid/openai/v1',
      `${cloudflare}/openai`,
      'https://gateway.ai.cloudflare.com.invalid/v1/account/gateway/azure-openai/resource/deployment',
    ]) {
      expect(catalogCost(model, mixedCache, { apiUrl }), apiUrl).toBeCloseTo(0.013225, 10);
    }
  });
});

describe('text and embedding pricing', () => {
  it.each([
    { cached_tokens: 40, cached_tokens_details: { image_tokens: 40 } },
    { cached_tokens: 140 },
  ])('prices chat-latest image inputs with cache details %j', (cacheDetails) => {
    expect(
      calculateOpenAIUsageCost(
        'chat-latest',
        {},
        {
          input_tokens: 200,
          output_tokens: 10,
          input_tokens_details: {
            text_tokens: 100,
            image_tokens: 100,
            ...cacheDetails,
          },
        },
      ),
    ).toBeCloseTo(
      ((200 - cacheDetails.cached_tokens) * 5 + cacheDetails.cached_tokens * 0.5 + 10 * 30) / 1e6,
      10,
    );
  });

  it('applies custom input costs to text-priced chat-latest image tokens', () => {
    const usage = {
      input_tokens: 200,
      output_tokens: 10,
      input_tokens_details: {
        text_tokens: 100,
        image_tokens: 100,
        cached_tokens: 40,
        cached_tokens_details: { image_tokens: 40 },
      },
    };

    expect(
      calculateOpenAIUsageCost('chat-latest', { inputCost: 10e-6, outputCost: 60e-6 }, usage),
    ).toBeCloseTo(200 * 10e-6 + 10 * 60e-6, 10);
    expect(calculateOpenAIUsageCost('chat-latest', { cost: 10e-6 }, usage)).toBeCloseTo(
      210 * 10e-6,
      10,
    );
  });

  it('keeps documented standard rates for chat-latest long prompts', () => {
    expect(
      calculateOpenAIUsageCost(
        'chat-latest',
        {},
        {
          input_tokens: 300_000,
          output_tokens: 1_000,
          input_tokens_details: { cached_tokens: 100_000 },
        },
      ),
    ).toBeCloseTo((200_000 * 5 + 100_000 * 0.5 + 1_000 * 30) / 1e6, 10);
  });

  it('does not invent non-standard service-tier pricing for chat-latest', () => {
    const usage = {
      input_tokens: 1_000,
      output_tokens: 100,
      input_tokens_details: { cached_tokens: 400 },
    };

    expect(
      calculateOpenAIUsageCost('chat-latest', {}, usage, { serviceTier: 'batch' }),
    ).toBeUndefined();
    expect(
      calculateOpenAIUsageCost('chat-latest', {}, usage, { serviceTier: 'flex' }),
    ).toBeUndefined();
    expect(
      calculateOpenAIUsageCost('chat-latest', {}, usage, { serviceTier: 'priority' }),
    ).toBeUndefined();
    expect(
      calculateOpenAIUsageCost('chat-latest', {}, usage, { serviceTier: 'premium' }),
    ).toBeUndefined();
    expect(calculateOpenAIUsageCost('chat-latest', {}, usage, { serviceTier: 'auto' })).toBeCloseTo(
      (600 * 5 + 400 * 0.5 + 100 * 30) / 1e6,
      10,
    );

    expect(
      calculateOpenAIUsageCost('chat-latest', { inputCost: 2e-6, outputCost: 3e-6 }, usage, {
        serviceTier: 'premium',
      }),
    ).toBeCloseTo(1_000 * 2e-6 + 100 * 3e-6, 10);
    expect(
      calculateOpenAIUsageCost('chat-latest', { inputCost: 2e-6, outputCost: 3e-6 }, usage, {
        serviceTier: 'priority',
      }),
    ).toBeCloseTo(1_000 * 2e-6 + 100 * 3e-6, 10);
  });

  it('applies explicit prices to custom chat-latest ids', () => {
    const config = { inputCost: 2e-6, outputCost: 3e-6 };
    const usage = { input_tokens: 1_000, output_tokens: 100 };
    expect(calculateOpenAIUsageCost('vendor/chat-latest', config, usage)).toBeCloseTo(
      1_000 * 2e-6 + 100 * 3e-6,
      10,
    );
    expect(
      calculateOpenAIUsageCost('vendor/chat-latest', config, usage, { cachedResponse: true }),
    ).toBe(0);
  });

  it('uses non-reasoning web search preview pricing for chat-latest aliases', () => {
    const output = {
      output: [{ type: 'web_search_call', action: { type: 'search' } }],
    };
    const config = { tools: [{ type: 'web_search_preview' as const }] };

    expect(calculateObservableOpenAIToolCost(output, 'chat-latest', config)).toBeCloseTo(0.025, 10);
    expect(calculateObservableOpenAIToolCost(output, 'openai/chat-latest', config)).toBeCloseTo(
      0.025,
      10,
    );
    expect(calculateObservableOpenAIToolCost(output, 'vendor/chat-latest', config)).toBeCloseTo(
      0.025,
      10,
    );
  });

  it('does not bill cached chat-latest responses with unsupported tiers', () => {
    expect(
      calculateOpenAIUsageCost(
        'chat-latest',
        {},
        { prompt_tokens: 10, completion_tokens: 5 },
        { cachedResponse: true, serviceTier: 'premium' },
      ),
    ).toBe(0);
  });

  it('uses audio overrides for chat-latest responses with unsupported tiers', () => {
    expect(
      calculateOpenAIUsageCost(
        'chat-latest',
        { audioInputCost: 0.01, audioOutputCost: 0.03 },
        {
          prompt_tokens: 3,
          completion_tokens: 2,
          prompt_tokens_details: { audio_tokens: 3 },
          completion_tokens_details: { audio_tokens: 2 },
        },
        { serviceTier: 'premium' },
      ),
    ).toBeCloseTo(0.09, 10);
  });

  it.each([
    ['chat-latest', 0.03775],
    ['gpt-5.3-codex', 0.0167125],
  ] as const)('bills cached input for %s at a discount', (model, cost) => {
    expect(catalogCost(model, chatUsage)).toBeCloseTo(cost, 10);
  });

  it('keeps Codex-only Spark and unsupported Flex pricing unknown', () => {
    expect(catalogCost('gpt-5.3-codex-spark', chatUsage)).toBeUndefined();
    expect(catalogCost('gpt-4.1', chatUsage, { serviceTier: 'flex' })).toBeUndefined();
  });

  it('prices GPT-5 mini cache reads at each published tier', () => {
    const model = 'gpt-5-mini';
    const legacyTier: OpenAIProcessingTier = 'priority';
    expect(catalogCost(model, chatUsage)).toBeCloseTo(0.0023875, 10);
    expect(catalogCost(model, chatUsage, { serviceTier: 'flex' })).toBeCloseTo(0.00119375, 10);
    expect(catalogCost(model, chatUsage, { serviceTier: legacyTier })).toBeCloseTo(0.0042975, 10);
  });

  it('requires custom rates above 272K for GPT-5.5 Pro Batch and Flex', () => {
    const batch = { serviceTier: 'batch' };
    const flex = { serviceTier: 'flex' };
    const model = 'gpt-5.5-pro';
    expect(catalogCost(model, short, batch)).toBeCloseTo(4.17, 10);
    expect(catalogCost(model, long, batch)).toBeUndefined();
    expect(catalogCost('gpt-5.5-pro-2026-04-23', long, flex)).toBeUndefined();
    expect(calculateOpenAIUsageCost(model, flatRate, long, batch)).toBeCloseTo(0.546002, 10);
    expect(calculateOpenAIUsageCost(model, rates, long, flex)).toBeCloseTo(0.547002, 10);
  });

  it('prices embedding prompt tokens with a batch discount', () => {
    const model = 'text-embedding-3-large';
    const usage = { prompt_tokens: 1000, total_tokens: 1000 };
    expect(catalogCost(model, usage)).toBeCloseTo(0.00013, 12);
    expect(catalogCost(model, usage, { serviceTier: 'batch' })).toBeCloseTo(0.000065, 12);
  });
});

const mixedAudio = {
  prompt_tokens: 30,
  completion_tokens: 23,
  prompt_tokens_details: { text_tokens: 21, audio_tokens: 9, cached_tokens: 5 },
  completion_tokens_details: { text_tokens: 16, audio_tokens: 7 },
};

describe('custom pricing', () => {
  const model = 'third-party/gpt-4o';
  const audioRates = { audioInputCost: 11 / 1e6, audioOutputCost: 19 / 1e6 };
  it('applies explicit rates without tier or cache discounts on an unknown gateway', () => {
    expect(
      calculateOpenAIUsageCost(model, rates, mixedCache, { serviceTier: 'batch' }),
    ).toBeCloseTo(0.007, 10);
    expect(
      calculateOpenAIUsageCost(model, flatRate, mixedCache, { serviceTier: 'flex' }),
    ).toBeCloseTo(0.006, 10);
    expect(
      calculateOpenAIUsageCost(model, { ...flatRate, inputCost: 0, ...outputRate }, mixedCache, {
        serviceTier: 'priority',
      }),
    ).toBeCloseTo(0.003, 10);
  });

  it('requires a text rate only for used directions', () => {
    expect(calculateOpenAIUsageCost(model, inputRate, mixedCache)).toBeUndefined();
    expect(calculateOpenAIUsageCost(model, outputRate, mixedCache)).toBeUndefined();
    expect(calculateOpenAIUsageCost(model, inputRate, { prompt_tokens: 2000 })).toBeCloseTo(
      0.004,
      10,
    );
    expect(calculateOpenAIUsageCost(model, outputRate, { output_tokens: 1000 })).toBeCloseTo(
      0.003,
      10,
    );
  });

  it('reports zero for priced local replays and leaves unpriced replays unknown', () => {
    const replay = { cachedResponse: true };
    expect(catalogCost(model, mixedCache, replay)).toBeUndefined();
    expect(calculateOpenAIUsageCost(model, { ...rates, ...audioRates }, mixedAudio, replay)).toBe(
      0,
    );
    expect(calculateOpenAIUsageCost(model, inputRate, { prompt_tokens: 2000 }, replay)).toBe(0);
  });

  it('uses custom audio alongside explicit or catalog text rates', () => {
    expect(calculateOpenAIUsageCost(model, { ...rates, ...audioRates }, mixedAudio)).toBeCloseTo(
      0.000322,
      12,
    );
    expect(calculateOpenAIUsageCost('gpt-4o', audioRates, mixedAudio)).toBeCloseTo(0.00043825, 12);
    expect(calculateOpenAIUsageCost(model, { cost: 0, audioCost: 0 }, mixedAudio)).toBe(0);
    expect(calculateOpenAIUsageCost(model, audioRates, mixedAudio)).toBeUndefined();
    expect(calculateOpenAIUsageCost(model, rates, mixedAudio)).toBeUndefined();
  });

  it('allows shared and directional rates for audio-only usage', () => {
    const usage = {
      input_tokens: 9,
      output_tokens: 7,
      input_tokens_details: { audio_tokens: 9 },
      output_tokens_details: { audio_tokens: 7 },
    };
    const audioCost = 20 / 1e6;
    expect(calculateOpenAIUsageCost(model, { audioCost }, usage)).toBeCloseTo(0.00032, 10);
    expect(
      calculateOpenAIUsageCost(
        model,
        { audioCost, audioInputCost: 0, audioOutputCost: 30 / 1e6 },
        usage,
      ),
    ).toBeCloseTo(0.00021, 10);
  });

  it.each(['prompt_tokens_details', 'completion_tokens_details'])(
    'leaves unknown image rates unpriced for %s',
    (field) => {
      expect(
        calculateOpenAIUsageCost(model, rates, { ...chatUsage, [field]: { image_tokens: 10 } }),
      ).toBeUndefined();
    },
  );
});

describe('multimodal catalogs', () => {
  it('prices mixed text and audio in Chat usage', () => {
    expect(catalogCost('gpt-4o-mini-audio-preview', mixedAudio)).toBeCloseTo(0.00024275, 10);
  });

  const imageUsage = {
    input_tokens: 222,
    output_tokens: 453,
    input_tokens_details: { text_tokens: 28, image_tokens: 194 },
  };
  it.each(['gpt-image-1.5', 'chatgpt-image-latest'])(
    'prices %s from the output breakdown',
    (model) => {
      const usage = {
        ...imageUsage,
        output_tokens_details: { text_tokens: 181, image_tokens: 272 },
      };
      expect(catalogCost(model, usage)).toBeCloseTo(0.012206, 10);
    },
  );

  it('requires an output breakdown for GPT Image 1.5', () => {
    expect(catalogCost('gpt-image-1.5', imageUsage)).toBeUndefined();
  });
});

describe('Bedrock OpenAI model card rates', () => {
  it.each([
    ['bedrock:gpt-daybreak-blue-5.6-sol', 'us-east-2', 'default', 1.52686875, 3.0372485],
    ['openai.gpt-6-sol', 'us-east-1', 'default', 0.6085475, 1.2115994],
    ['openai.gpt-daybreak-blue-6-sol', 'us-east-1', 'default', 0.6085475, 1.2115994],
    ['openai.gpt-6-luna', 'us-east-1', 'default', 0.030427375, 0.06057997],
    ['openai.gpt-daybreak-blue-6-luna', 'us-east-1', 'default', 0.030427375, 0.06057997],
    ['gpt-6.2-astra', 'us-east-1', 'default', 2.43397, 4.8459576],
    ['gpt-6.3-astra', 'us-east-1', 'default', 2.43397, 4.8459576],
    ['gpt-6.2-sol', 'us-east-1', 'default', 0.6084925, 1.2114894],
    ['gpt-6.1-sol', 'us-east-1', 'default', 0.6084925, 1.2114894],
    ['gpt-6.1-sol', 'us-east-1', 'ultrafast', 3.650955, 7.2689364],
    ['gpt-6-astra', 'us-west-2', 'default', 3.0427375, 6.057997],
    ['gpt-6-cyber', 'us-east-1', 'default', 6.085475, 12.115994],
    ['gpt-6.2-cyber', 'us-east-1', 'default', 12.16985, 24.229788],
    ['gpt-6-astra', 'us-east-1', 'ultrafast', 18.256425, 36.347982],
  ] as const)(
    'prices %s on Mantle in %s (%s)',
    (model, region, serviceTier, standard, longContext) => {
      const usage = mixedCache;
      const options = {
        apiUrl: `https://bedrock-mantle.${region}.api.aws/openai/v1`,
        serviceTier,
      };
      for (const [tokens, expected] of [
        [272_000, standard],
        [272_001, longContext],
      ]) {
        expect(catalogCost(model, { ...usage, input_tokens: tokens }, options)).toBeCloseTo(
          expected,
          10,
        );
      }
      expect(catalogCost(model, usage, { ...options, serviceTier: 'flex' })).toBeUndefined();
    },
  );
  it.each([
    ['gpt-6-sol', 'us-west-1', 'default'],
    ['gpt-daybreak-blue-6-sol', 'us-west-1', 'default'],
    ['gpt-6.2-sol', 'us-east-1', 'ultrafast'],
    ['gpt-6.2-astra', 'us-west-2', 'ultrafast'],
    ['gpt-6.2-sol', 'us-east-2', 'default'],
    ['gpt-6.3-astra', 'us-west-2', 'default'],
    ['gpt-6.1-terra', 'us-east-2', 'default'],
    ['gpt-6-sol', 'us-east-1', 'priority'],
    ['gpt-6-luna', 'us-west-2', 'default'],
    ['gpt-6.3-astra', 'us-east-1', 'ultrafast'],
    ['gpt-6.3-astra-healthcare', 'us-east-1', 'default'],
    ['gpt-6.2-astra', 'us-gov-west-1', 'default'],
    ['gpt-6.2-astra', 'cn-north-1', 'default'],
    ['bedrock:gpt-daybreak-blue-5.6-sol', 'us-east-1', 'default'],
    ['gpt-6.1-sol', 'us-east-2', 'default'],
    ['gpt-6-astra', 'us-west-2', 'ultrafast'],
    ['gpt-6-cyber', undefined, 'default'],
    ['gpt-6.2-cyber', undefined, 'default'],
    ['gpt-6-cyber', 'us-west-2', 'default'],
    ['gpt-6.2-cyber', 'us-west-2', 'default'],
    ['gpt-6.2-cyber', 'us-east-1', 'priority'],
  ] as const)('leaves unsupported %s %s %s rates unknown', (model, region, serviceTier) => {
    const options = { provider: 'bedrock', region, serviceTier };
    expect(catalogCost(model, mixedCache, options)).toBeUndefined();
    expect(calculateOpenAIUsageCost(model, { cost: 0 }, mixedCache, options)).toBe(0);
  });
  it('prices Bedrock GPT-6.2 Astra Ultrafast using the creation time of the response', () => {
    const usage = mixedCache;
    const options = { apiUrl: 'https://bedrock-mantle.us-east-1.api.aws/openai/v1' };
    const standard = 0.05797;
    const listPriceStart = Date.parse('2027-03-01T08:00:00Z') / 1000;
    for (const [createdAt, multiplier] of [
      [listPriceStart - 1, 3],
      [listPriceStart, 6],
    ]) {
      expect(
        catalogCost('gpt-6.2-astra', usage, {
          ...options,
          serviceTier: 'ultrafast',
          createdAt,
        }),
      ).toBeCloseTo(standard * multiplier, 10);
    }
  });

  it('leaves Bedrock GPT-6.2 unpriced when cache writes are missing or use an unpriced lifetime', () => {
    const options = { apiUrl: 'https://bedrock-mantle.us-east-1.api.aws/openai/v1' };
    for (const details of [
      { cached_tokens: 500 },
      {
        cached_tokens: 500,
        cache_write_tokens: 250,
        cache_write_tokens_details: { ttl_12h_tokens: 250 },
      },
    ]) {
      const usage = { input_tokens: 2000, output_tokens: 1000, input_tokens_details: details };
      expect(catalogCost('gpt-6.2-sol', usage, options)).toBeUndefined();
      expect(
        calculateOpenAIUsageCost('gpt-6.2-sol', { inputCost: 3 / 1e6 }, usage, options),
      ).toBeCloseTo(0.017, 10);
    }
  });

  it('prices GPT-5.4 short-context input in GovCloud West including cache reads', () => {
    const options = { apiUrl: 'https://bedrock-mantle.us-gov-west-1.api.aws/openai/v1' };
    const usage = {
      input_tokens: 272_000,
      input_tokens_details: { cached_tokens: 500 },
      output_tokens: 1000,
    };
    expect(catalogCost('gpt-5.4', usage, options)).toBeCloseTo(0.93673125, 10);
    expect(catalogCost('gpt-5.4', { ...usage, input_tokens: 272_001 }, options)).toBeUndefined();
  });
  it.each([
    ['gpt-6.2-astra', 'global', 'default', 0.0527],
    ['gpt-6.2-astra', 'us', 'default', 0.05797],
    ['gpt-6.2-sol', 'global', 'default', 0.013175],
    ['gpt-6.2-sol', 'us', 'default', 0.0144925],
    ['gpt-6-cyber', 'us', 'default', 0.145475],
    ['gpt-6-cyber', 'global', 'default', 0.13225],
    ['gpt-6.1-sol', 'us', 'default', 0.0144925],
    ['gpt-6.1-sol', 'global', 'default', 0.013175],
    ['gpt-6-astra', 'us', 'ultrafast', 0.436425],
    ['gpt-6-astra', 'global', 'ultrafast', 0.39675],
  ] as const)(
    'prices %s Runtime %s profile, %s tier',
    (model, bedrockProfile, serviceTier, cost) => {
      expect(
        catalogCost(model, mixedCache, {
          apiUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1',
          bedrockProfile,
          serviceTier,
        }),
      ).toBeCloseTo(cost, 10);
    },
  );
});

describe('Bedrock GPT-5.6 Cyber', () => {
  const model = 'bedrock:gpt-5.6-cyber';
  const usage = mixedCache;
  const govCloudUrl = 'https://bedrock-mantle.us-gov-east-1.api.aws/openai/v1';

  it.each([
    ['us-east-2', 3.817171875, 0.11, 0.0825],
    ['us-gov-east-1', 4.6847109375, 0.135, 0.10125],
  ] as const)(
    'prices Standard short-context usage in %s',
    (region, expected, chatCost, outputCost) => {
      const apiUrl = `https://bedrock-mantle.${region}.api.aws/openai/v1`;
      const inputs = 272_000;

      for (const options of [
        { apiUrl, region: 'us-gov-west-1', regionalProcessing: true },
        {
          apiUrl: `https://bedrock-mantle-fips.${region}.amazonaws.com/openai/v1`,
          region: 'us-east-2',
        },
        {
          apiUrl: `https://vpce-example.bedrock-mantle.${region}.vpce.amazonaws.com./openai/v1`,
          region: 'us-east-2',
        },
        { apiUrl: 'https://proxy.example/v1', region, serviceTier: 'default' },
      ]) {
        expect(catalogCost(model, { ...usage, input_tokens: inputs }, options)).toBeCloseTo(
          expected,
          10,
        );
      }
      // The generic OpenAI client sends the wire name to the same Mantle endpoint.
      for (const id of [model, 'openai.gpt-5.6-cyber']) {
        expect(
          catalogCost(id, { prompt_tokens: 2000, completion_tokens: 1000 }, { apiUrl }),
        ).toBeCloseTo(chatCost, 10);
        expect(
          catalogCost(id, { input_tokens: 2000, output_tokens: 1000 }, { apiUrl }),
        ).toBeUndefined();
      }
      expect(calculateOpenAIUsageCost(model, { inputCost: 0 }, usage, { apiUrl })).toBeCloseTo(
        outputCost,
        10,
      );
      expect(catalogCost(model, usage, { apiUrl, cachedResponse: true })).toBe(0);
    },
  );

  it('requires a supported region, tier, and context to estimate charges', () => {
    for (const options of [
      {},
      {
        apiUrl: 'https://bedrock-mantle.us-gov-west-1.api.aws/openai/v1',
        region: 'us-gov-east-1',
      },
      {
        apiUrl: 'https://bedrock-runtime.us-gov-east-1.amazonaws.com/openai/v1',
        region: 'us-gov-east-1',
      },
      {
        apiUrl:
          'https://vpce-example.bedrock-runtime-fips.us-gov-east-1.vpce.amazonaws.com/openai/v1',
        region: 'us-east-2',
      },
      { apiUrl: 'https://proxy.example/v1' },
      ...['flex', 'priority', 'auto', 'future-tier'].map((serviceTier) => ({
        apiUrl: govCloudUrl,
        serviceTier,
      })),
    ]) {
      expect(catalogCost(model, usage, options)).toBeUndefined();
      expect(calculateOpenAIUsageCost(model, flatRate, usage, options)).toBeCloseTo(0.006, 10);
    }
    expect(
      catalogCost(model, { ...usage, input_tokens: 272_001 }, { apiUrl: govCloudUrl }),
    ).toBeUndefined();
    expect(
      catalogCost(
        model,
        {
          ...usage,
          input_tokens_details: {
            ...usage.input_tokens_details,
            cache_write_tokens_details: { ttl_12h_tokens: 250 },
          },
        },
        { apiUrl: govCloudUrl },
      ),
    ).toBeUndefined();
  });
});

describe('mixed cache lifetimes', () => {
  // 500 reads, 200 short-lived writes and 50 long-lived writes in each ledger.
  it.each([
    ['gpt-6.2-astra', 272_000, 2.2132],
    ['gpt-6.2-astra', 272_001, 4.406416],
    ['gpt-6.2-sol', 272_000, 0.5533],
    ['gpt-6.2-sol', 272_001, 1.101604],
  ] as const)(
    'prices %s at %s input tokens across tiers and the Ultrafast promotion',
    (model, input_tokens, standard) => {
      const usage = {
        ...mixedCache,
        input_tokens,
        input_tokens_details: {
          ...mixedCache.input_tokens_details,
          cache_write_tokens_details: { ttl_12h_tokens: 50 },
        },
      };
      const cutoff = Date.parse('2027-03-01T08:00:00Z') / 1000;
      for (const [options, multiplier] of [
        [{ serviceTier: 'default' }, 1],
        [{ serviceTier: 'batch' }, 0.5],
        [{ serviceTier: 'fast' }, 2],
        [{ apiUrl: eu }, 1.1],
        [{ apiUrl: eu, completionWindow: '2h', serviceTier: 'default' }, 0.77],
        [{ serviceTier: 'ultrafast', createdAt: cutoff - 1 }, 3],
        [{ serviceTier: 'ultrafast', createdAt: cutoff }, 6],
      ] as const) {
        expect(catalogCost(model, usage, options), JSON.stringify(options)).toBeCloseTo(
          standard * multiplier,
          10,
        );
      }
    },
  );

  it.each([
    [272_000, 2.2132],
    [272_001, 4.406416],
  ])(
    'prices GPT-6.3 Astra cache reads and both write lifetimes at %i input tokens',
    (input_tokens, standard) => {
      const model = 'gpt-6.3-astra';
      const usage = {
        ...mixedCache,
        input_tokens,
        input_tokens_details: {
          ...mixedCache.input_tokens_details,
          cache_write_tokens_details: { ttl_12h_tokens: 50 },
        },
      };
      expect(catalogCost(model, usage)).toBeCloseTo(standard, 10);
      expect(catalogCost(model, usage, { serviceTier: 'fast' })).toBeCloseTo(standard * 2, 10);
      expect(catalogCost(model, usage, { serviceTier: 'batch' })).toBeCloseTo(standard / 2, 10);
      expect(catalogCost(model, usage, { apiUrl: eu })).toBeCloseTo(standard * 1.1, 10);
      expect(catalogCost(model, usage, { serviceTier: 'ultrafast' })).toBeUndefined();
      expect(catalogCost(model, usage, { completionWindow: '2h' })).toBeCloseTo(standard * 0.7, 10);
    },
  );

  it('uses the reported GPT-6.3 Astra audio tokens once, including reads and writes', () => {
    const model = 'gpt-6.3-astra';
    const usage = {
      ...mixedCache,
      input_tokens_details: {
        ...mixedCache.input_tokens_details,
        audio_tokens: 1800,
        cached_tokens_details: { audio_tokens: 500 },
      },
    };
    // 1,250 regular inputs, 500 cache hits, 250 writes, and 1,000 outputs.
    expect(catalogCost(model, usage)).toBeCloseTo(0.0527, 10);
    expect(
      catalogCost(model, { ...usage, output_tokens_details: { audio_tokens: 1 } }),
    ).toBeUndefined();
    const audioOnly = {
      input_tokens: 1200,
      input_tokens_details: { audio_tokens: 1200, cache_write_tokens: 0 },
    };
    expect(calculateOpenAIUsageCost(model, { audioInputCost: 2 / 1e6 }, audioOnly)).toBeCloseTo(
      0.0024,
      10,
    );
  });

  it.each([
    ['gpt-6.3-astra-healthcare', 1.784, 3.548016, 0.1044, 0.084],
    ['gpt-6.2-astra-healthcare', 1.784, 3.548016, 0.1044, 0.084],
    ['gpt-6.2-sol-healthcare', 0.446, 0.887004, 0.0261, 0.024],
    ['gpt-6.1-terra-healthcare', 0.223, 0.443502, 0.01305, 0.014],
    ['gpt-6-luna-healthcare', 0.0226, 0.0449502, 0.00131, 0.005],
  ] as const)(
    'prices %s only when all rates are published',
    (model, standard, longCost, fastCost, override) => {
      expect(catalogCost(model, short)).toBeCloseTo(standard, 10);
      expect(catalogCost(model, long)).toBeCloseTo(longCost, 10);
      const fast = { serviceTier: 'fast' };
      const reads = {
        ...mixedCache,
        input_tokens_details: { cached_tokens: 500, cache_write_tokens: 0 },
      };
      expect(catalogCost(model, reads, fast)).toBeCloseTo(fastCost, 10);
      expect(calculateOpenAIUsageCost(model, inputRate, mixedCache, fast)).toBeCloseTo(
        override,
        10,
      );
      for (const serviceTier of ['batch', 'ultrafast', 'fast']) {
        expect(catalogCost(model, mixedCache, { serviceTier })).toBeUndefined();
        expect(calculateOpenAIUsageCost(model, flatRate, mixedCache, { serviceTier })).toBeCloseTo(
          0.006,
          10,
        );
      }
    },
  );

  it.each([
    ['gpt-6-astra-healthcare', 0.0655, 5.50602, 0.054],
    ['gpt-6.1-sol-healthcare', 0.01305, 1.101104, 0.014],
  ] as const)(
    'prices %s reads without inferring a cache-write rate',
    (model, standard, longCost, override) => {
      const reads = { ...mixedCache, input_tokens_details: { cached_tokens: 500 } };
      const longReads = {
        ...reads,
        input_tokens: 272_001,
        input_tokens_details: { cached_tokens: 500, cache_write_tokens: 0 },
      };
      expect(catalogCost(model, reads)).toBeCloseTo(standard, 10);
      expect(catalogCost(model, longReads)).toBeCloseTo(longCost, 10);
      expect(catalogCost(model, reads, { serviceTier: 'priority' })).toBeCloseTo(standard * 2, 10);
      expect(catalogCost(model, longReads, { serviceTier: 'fast' })).toBeCloseTo(longCost * 2, 10);
      expect(catalogCost(model, mixedCache)).toBeUndefined();
      expect(calculateOpenAIUsageCost(model, inputRate, mixedCache)).toBeCloseTo(override, 10);
      for (const serviceTier of ['batch', 'ultrafast', 'unknown']) {
        expect(catalogCost(model, reads, { serviceTier })).toBeUndefined();
      }
      expect(catalogCost(model, reads, { provider: 'azure' })).toBeUndefined();
      expect(catalogCost(model, reads, { provider: 'bedrock' })).toBeUndefined();
    },
  );

  it.each(['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra', ...HEALTHCARE_BASE_MODELS.keys()])(
    'requires explicit prices for unpublished %s rates',
    (model) => {
      for (const options of [
        { serviceTier: 'flex' },
        { apiUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1' },
        { provider: 'bedrock' },
        { provider: 'azure' },
      ]) {
        expect(catalogCost(model, mixedCache, options)).toBeUndefined();
        expect(calculateOpenAIUsageCost(model, flatRate, mixedCache, options)).toBeCloseTo(
          0.006,
          10,
        );
      }
    },
  );

  it.each([
    [272_000, 0.27995, 0.821],
    [272_001, 0.557402, 0.823503],
  ])(
    'prices regional GPT-6.1 Terra at %s input tokens with both lifetimes',
    (input_tokens, standard, custom) => {
      const usage = {
        input_tokens,
        output_tokens: 1000,
        input_tokens_details: {
          cached_tokens: 4000,
          cache_write_tokens: 7000,
          cache_write_tokens_details: { ttl_30m_tokens: 3000, ttl_12h_tokens: 4000 },
        },
      };
      for (const [serviceTier, multiplier] of [
        ['default', 1],
        ['flex', 0.5],
        ['batch', 0.5],
        ['priority', 2],
      ] as const) {
        expect(catalogCost('gpt-6.1-terra', usage, { apiUrl: eu, serviceTier })).toBeCloseTo(
          standard * 1.1 * multiplier,
          10,
        );
      }
      expect(calculateOpenAIUsageCost('gpt-6.1-terra', { inputCost: 3 / 1e6 }, usage)).toBeCloseTo(
        custom,
        10,
      );
    },
  );
});

describe('Bedrock GPT-6.1 Terra', () => {
  const model = 'gpt-6.1-terra';
  const provider = 'bedrock';
  it.each([
    [272_000, 0.27395, 0.8215],
    [272_001, 0.545402, 0.824253],
  ])(
    'bills standard or regional processing at %s input tokens',
    (input_tokens, standard, custom) => {
      const usage = {
        input_tokens,
        output_tokens: 1000,
        input_tokens_details: { cached_tokens: 4000, cache_write_tokens: 3000 },
      };
      for (const serviceTier of [undefined, null, 'default', 'standard']) {
        expect(catalogCost(model, usage, { provider, serviceTier })).toBeCloseTo(standard, 10);
        expect(
          catalogCost(model, usage, {
            provider,
            serviceTier,
            regionalProcessing: true,
          }),
        ).toBeCloseTo(standard * 1.1, 10);
      }
      expect(
        calculateOpenAIUsageCost(model, { inputCost: 3 / 1e6 }, usage, {
          provider,
          regionalProcessing: true,
        }),
      ).toBeCloseTo(custom, 10);
      expect(catalogCost(model, usage, { provider, cachedResponse: true })).toBe(0);
    },
  );

  it('requires explicit input and output rates outside standard processing', () => {
    for (const serviceTier of [
      'priority',
      'fast',
      'flex',
      'batch',
      'ultrafast',
      'reserved',
      'unknown',
    ]) {
      const options = { provider, serviceTier, regionalProcessing: true };
      expect(catalogCost(model, mixedCache, options), serviceTier).toBeUndefined();
      expect(calculateOpenAIUsageCost(model, inputRate, mixedCache, options)).toBeUndefined();
      expect(calculateOpenAIUsageCost(model, rates, mixedCache, options)).toBeCloseTo(0.007, 10);
    }
  });

  it('requires a published model ID and reported cache writes', () => {
    expect(
      catalogCost(model, { input_tokens: 1000, output_tokens: 1000 }, { provider }),
    ).toBeUndefined();
    expect(catalogCost(model + '-unpublished', mixedCache, { provider })).toBeUndefined();
    expect(catalogCost(model, undefined, { provider })).toBeUndefined();
  });
});

it.each([
  [short, 2.676],
  [long, 5.322024],
] as const)('charges GPT-6.1 Sol Ultrafast by context for %j', (usage, cost) => {
  expect(catalogCost('gpt-6.1-sol', usage, { serviceTier: 'ultrafast' })).toBeCloseTo(cost, 10);
});
describe('background completion windows', () => {
  it.each(['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'])(
    'discounts the catalog rates and preserves custom overrides for %s',
    (model) => {
      const usage = mixedCache;
      const standard = catalogCost(model, usage)!;
      expect(catalogCost(model, usage, { completionWindow: '8h' })).toBeCloseTo(standard * 0.6, 10);
      expect(
        calculateOpenAIUsageCost(model, flatRate, usage, { completionWindow: '8h' }),
      ).toBeCloseTo(0.006, 10);
    },
  );

  it.each([
    { model: 'gpt-6.1-sol', options: { completionWindow: '2h' } },
    { model: 'gpt-6.2-sol', options: { completionWindow: 'soonest' } },
    {
      model: 'gpt-6.2-sol',
      options: { completionWindow: '8h', apiUrl: 'https://gateway.example/v1' },
    },
    { model: 'gpt-6.2-sol', options: { completionWindow: '2h', serviceTier: 'fast' } },
    { model: 'gpt-6.2-sol', options: { completionWindow: '2h', serviceTier: 'auto' } },
    { model: 'gpt-6.1-terra', options: { completionWindow: '2h', provider: 'bedrock' } },
  ])('preserves pricing for ineligible $model requests with $options', ({ model, options }) => {
    const usage = mixedCache;
    const withoutWindow = catalogCost(model, usage, {
      ...options,
      completionWindow: undefined,
    });
    expect(catalogCost(model, usage, options)).toBe(withoutWindow);
  });
});
it('applies the cached-input discount to top-level cached_tokens (Moonshot-style usage)', () => {
  // Some OpenAI-compatible APIs (e.g. Moonshot) report cached prompt tokens at
  // the top level of usage instead of inside prompt_tokens_details. The token
  // usage layer already surfaces them as cacheReadInputTokens; billing must
  // discount them the same way as nested prompt_tokens_details.cached_tokens.
  const topLevelCached = {
    prompt_tokens: 1_000,
    completion_tokens: 100,
    total_tokens: 1_100,
    cached_tokens: 800,
  };
  const nestedCached = {
    prompt_tokens: 1_000,
    completion_tokens: 100,
    total_tokens: 1_100,
    prompt_tokens_details: { cached_tokens: 800 },
  };

  const expected = (200 * 0.15 + 800 * 0.075 + 100 * 0.6) / 1e6;
  expect(calculateOpenAIUsageCost('gpt-4o-mini', {}, topLevelCached)).toBeCloseTo(expected, 10);
  expect(calculateOpenAIUsageCost('gpt-4o-mini', {}, nestedCached)).toBeCloseTo(expected, 10);
  expect(extractOpenAIBillingUsage(topLevelCached).cachedInputTokens).toBe(800);
});

it.each(['32', -1, 0.5])('ignores an invalid DeepSeek cache count (%j)', (value) => {
  const usage = { prompt_cache_hit_tokens: value };
  expect(getTokenUsage({ usage }, false).completionDetails).toBeUndefined();
});

it.each([
  [{ cached_input_tokens: 400, cached_tokens: 800 }, 400],
  [{ cached_tokens: 32 }, 32],
  [{ prompt_cache_hit_tokens: 32 }, 32],
  [{ cached_tokens: 7, prompt_cache_hit_tokens: 24 }, 7],
  [{ prompt_tokens_details: { cached_tokens: 32 }, prompt_cache_hit_tokens: 24 }, 32],
  [{ prompt_tokens_details: { cached_tokens: 0 }, prompt_cache_hit_tokens: 24 }, 0],
  [{ prompt_tokens_details: { cached_tokens: -1 }, prompt_cache_hit_tokens: 24 }, 24],
  [{ input_tokens_details: { cached_tokens: 'bad' }, prompt_cache_hit_tokens: 24 }, 24],
  [{ prompt_tokens_details: { cached_tokens: 0 }, cached_tokens: 800 }, 0],
])('uses the same cached count for billing and token reporting', (details, expected) => {
  const usage = { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, ...details };

  expect(extractOpenAIBillingUsage(usage).cachedInputTokens).toBe(expected);
  expect(getTokenUsage({ usage }, false)).toEqual({
    prompt: 1000,
    completion: 100,
    total: 1100,
    numRequests: 1,
    completionDetails: { cacheReadInputTokens: expected },
  });
  expect(getOpenAICompletionTokenDetails(usage)?.cacheReadInputTokens ?? 0).toBe(expected);
});

it.each([
  ['us-gov', 'us-west-2'],
  ['global', 'us-gov-east-1'],
])('rejects profile %s in a different partition (%s)', (scope, region) => {
  expect(getBedrockGptInferenceProfile(scope + '.openai.gpt-5.6-luna', region)).toBeNull();
});

it.each([
  ['aws', 'us-gov-west-1', 'global'],
  ['aws-us-gov', 'us-east-1', 'us-gov'],
])(
  'keeps inference profiles with inconsistent AWS geography opaque',
  (partition, region, profile) => {
    const arn = `arn:${partition}:bedrock:${region}:123456789012:inference-profile/${profile}.openai.gpt-6-cyber`;
    expect(getBedrockGptInferenceProfile(arn)).toBeNull();
  },
);

it.each([
  [
    'arn:aws-us-gov:bedrock:us-east-2:123456789012:inference-profile/us-gov.openai.gpt-5.6-cyber',
    undefined,
  ],
  ['us-gov.openai.gpt-5.6-cyber', 'us-east-1'],
  ['global.openai.gpt-daybreak-blue-5.6-sol', 'us-gov-east-1'],
] as const)('does not bill cross-partition profiles %s', (profile, region) => {
  expect(getBedrockGptInferenceProfile(profile, region)).toBeNull();
});
