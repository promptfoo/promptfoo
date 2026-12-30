import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCache, withCacheEnabled } from '../../../src/cache';
import logger from '../../../src/logger';
import { loadApiProvider } from '../../../src/providers';
import { calculateImageCost, OpenAiImageProvider } from '../../../src/providers/openai/image';
import { OpenAiResponsesProvider } from '../../../src/providers/openai/responses';
import { withFetchRetryContext } from '../../../src/util/fetch/retryContext';
import { mockHttp } from '../mockHttp';

type Config = OpenAiImageProvider['config'];
const fetchImage = mockHttp('OPENAI_');
const prompt = 'A [blue] mug\non a table';
const url = 'https://example.com/image.png';
const pixels = { data: [{ b64_json: 'AA==' }] };
const usage = {
  input_tokens: 12,
  output_tokens: 34,
  total_tokens: 46,
  input_tokens_details: { text_tokens: 12, image_tokens: 0 },
};
const retired = [
  'dall-e-2',
  'dall-e-3',
  'gpt-image-1',
  'gpt-image-1-mini',
  'gpt-image-1.5',
  'gpt-image-1.5-2025-12-16',
  'chatgpt-image-latest',
];
function create(model: string, config: Config = {}) {
  const apiBaseUrl = retired.includes(model) ? 'https://gateway.example/v1' : undefined;
  return new OpenAiImageProvider(model, { config: { apiKey: 'test-key', apiBaseUrl, ...config } });
}
const request = () => fetchImage.mock.calls[0][0];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await getCache().clear();
});

describe('image model lifecycle', () => {
  it.each(retired)('rejects retired native image model %s before dispatch', async (model) => {
    const image = new OpenAiImageProvider(model, { config: { apiKey: 'test-key' } });
    await expect(image.callApi(prompt)).rejects.toThrow('has been retired');
    expect(fetchImage).not.toHaveBeenCalled();
  });

  it('uses the configured active model when the provider ID names a retired model', async () => {
    fetchImage.mockResolvedValueOnce(Response.json(pixels));
    const model = 'gpt-image-2.6-flare';
    const image = await loadApiProvider('openai:image:gpt-image-1.5', {
      options: { config: { apiKey: 'test-key', model } },
    });
    await image.callApi(prompt);
    expect(request().url).toBe('https://api.openai.com/v1/images/generations');
    expect(await request().json()).toMatchObject({ model });
  });
});

describe('Responses image generation tools', () => {
  const retiredTool = { type: 'image_generation', model: 'gpt-image-1.5' } as const;
  const activeTool = { type: 'image_generation', model: 'gpt-image-2.6-flare' } as const;

  it.each([
    { type: 'additional_tools', role: 'developer', tools: [retiredTool] },
    { type: 'tool_search_output', tools: [retiredTool] },
  ])('rejects a retired image model in $type input', async (item) => {
    const provider = new OpenAiResponsesProvider('gpt-5.5');
    await expect(provider.getOpenAiBody(JSON.stringify([item]))).rejects.toThrow(
      'gpt-image-1.5 has been retired',
    );
  });

  it('checks the SVG author model independently of the image model', async () => {
    const tools = [{ ...activeTool, output_format: 'svg', svg: { model: 'gpt-5' } }];
    const provider = new OpenAiResponsesProvider('gpt-5.5', { config: { passthrough: { tools } } });
    await expect(provider.getOpenAiBody(prompt)).rejects.toThrow('gpt-5 has been retired');
  });

  it.each([{ tools: [retiredTool] }, { passthrough: { tools: [retiredTool] } }])(
    'rejects a retired image model in prompt overrides %j before dispatch',
    async (config) => {
      const provider = new OpenAiResponsesProvider('gpt-5.5', {
        config: { apiKey: 'test-key', tools: [activeTool] },
      });
      await expect(
        provider.callApi(prompt, { prompt: { raw: prompt, label: 'mug', config }, vars: {} }),
      ).rejects.toThrow('gpt-image-1.5 has been retired');
      expect(fetchImage).not.toHaveBeenCalled();
    },
  );

  it('accepts a current image model that replaces a retired tool through passthrough', async () => {
    const provider = new OpenAiResponsesProvider('gpt-5.5', {
      config: { tools: [retiredTool], passthrough: { tools: [activeTool] } },
    });
    const { body } = await provider.getOpenAiBody(prompt);
    expect(body.tools).toEqual([activeTool]);
  });

  it('preserves a retired image model on a compatible gateway', async () => {
    const provider = new OpenAiResponsesProvider('gpt-5.5', {
      config: { apiBaseUrl: 'https://gateway.example/v1', tools: [retiredTool] },
    });
    const { body } = await provider.getOpenAiBody(prompt);
    expect(body.tools).toEqual([retiredTool]);
  });
});

describe('DALL-E requests and results', () => {
  it('submits the DALL-E 3 style, quality and headers and returns a markdown image', async () => {
    fetchImage.mockResolvedValue(Response.json({ data: [{ url }] }));
    const result = await create('dall-e-3', {
      style: 'vivid',
      quality: 'hd',
      organization: 'org',
      headers: { 'X-Route': 'blue' },
    }).callApi(prompt);
    const sent = request();
    expect(sent.url).toBe('https://gateway.example/v1/images/generations');
    expect(sent.method).toBe('POST');
    expect(Object.fromEntries(sent.headers)).toMatchObject({
      authorization: 'Bearer test-key',
      'content-type': 'application/json',
      'openai-organization': 'org',
      'x-route': 'blue',
    });
    expect(await request().json()).toEqual({
      model: 'dall-e-3',
      prompt,
      n: 1,
      size: '1024x1024',
      response_format: 'url',
      quality: 'hd',
      style: 'vivid',
    });
    expect(result).toMatchObject({
      output: `![A (blue) mug on a table](${url})`,
      images: [{ data: url, mimeType: 'image/png' }],
      cached: false,
      cost: 0.08,
    });
  });

  it('merges the count, omits DALL-E 3 fields, and collects URL assets using their extensions', async () => {
    const jpg = 'https://example.com/image.jpg?size=large';
    const unknown = 'https://example.com/generated-image';
    fetchImage.mockResolvedValue(Response.json({ data: [{ url: jpg }, { url: unknown }] }));
    const image = new OpenAiImageProvider('dall-e-2', {
      id: 'custom',
      env: { OPENAI_API_BASE_URL: 'https://custom.example/v1' },
      config: { apiKey: 'test-key', n: 1, style: 'vivid', quality: 'hd' },
    });
    expect(image.id()).toBe('custom');
    const result = await image.callApi(prompt, {
      prompt: { raw: prompt, label: 'mug', config: { n: 2 } },
      vars: {},
    });
    expect(request().url).toBe('https://custom.example/v1/images/generations');
    expect(await request().json()).toEqual({
      model: 'dall-e-2',
      prompt,
      n: 2,
      size: '1024x1024',
      response_format: 'url',
    });
    expect(result.output).toContain(`](${jpg})`);
    expect(result.images).toEqual([{ data: jpg, mimeType: 'image/jpeg' }, { data: unknown }]);
    expect(result.cost).toBe(0.04);
  });
});

describe('generated images, dimensions and prices', () => {
  const base64 = { response_format: 'b64_json' } as const;
  const webp = {
    quality: 'high',
    background: 'transparent',
    output_format: 'webp',
    output_compression: 0,
    moderation: 'low',
    user: 'customer',
  } as const;
  const opaque = { ...webp, background: 'opaque' } as const;

  it.each([
    ['gateway-model', '1024x1024', 'high'],
    ['dall-e-2', 'auto', undefined],
    ['dall-e-3', '1024x1024', 'auto'],
    ['gpt-image-1-mini', '1024x1024', undefined],
    ['gpt-image-1.5', '2048x1152', 'high'],
    ['gpt-image-2.5-flare-2026-09-08', '1024x1024', 'high'],
    ['gpt-image-2.5-sunburst', '1024x1024', 'max'],
    ['gpt-image-2.6-flare', '1024x1024', 'low'],
  ] as const)('explains a missing per-image rate for %s %s %s', (model, size, quality) => {
    const debug = vi.spyOn(logger, 'debug');
    expect(calculateImageCost(model, size, quality, 4)).toBeUndefined();
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('No per-image rate'), {
      model,
      size,
      quality,
    });
  });

  it.each([
    ['dall-e-2', '256x256', { ...base64, n: 3 }, 0.048],
    ['dall-e-2', '512x512', base64, 0.018],
    ['dall-e-3', '1024x1792', { ...base64, quality: 'standard' }, 0.08],
    ['dall-e-3', '1024x1792', { ...base64, quality: 'hd' }, 0.12],
    ['dall-e-3', '1792x1024', { ...base64, quality: 'hd' }, 0.12],
    ['gateway-model', 'custom-size', base64, undefined],
    ['gpt-image-1', 'auto', {}, undefined],
    ['gpt-image-1', '1024x1024', { quality: 'auto' }, undefined],
    ['gpt-image-1.5', 'auto', { quality: 'high' }, undefined],
    ['chatgpt-image-latest', 'auto', { quality: 'auto' }, undefined],
    ['gpt-image-1', '1024x1024', {}, undefined],
    ['gpt-image-1', '1024x1024', { quality: 'low' }, 0.011],
    [
      'gpt-image-1',
      '1024x1536',
      { quality: 'medium', output_format: 'jpeg', output_compression: 80 },
      0.063,
    ],
    ['gpt-image-1', '1024x1024', webp, 0.167],
    ['gpt-image-1-mini', 'auto', {}, undefined],
    ['gpt-image-1-mini', '1024x1024', {}, undefined],
    ['gpt-image-1-mini', '1024x1024', { quality: 'low' }, 0.005],
    ['gpt-image-1-mini', '1024x1024', { quality: 'medium' }, 0.011],
    ['gpt-image-1-mini', '1024x1536', webp, 0.052],
    ['gpt-image-1.5', 'auto', {}, undefined],
    ['gpt-image-1.5', '1024x1024', {}, undefined],
    ['gpt-image-1.5', '1024x1024', { quality: 'low' }, 0.009],
    ['gpt-image-1.5', '1024x1024', { quality: 'medium' }, 0.034],
    ['gpt-image-1.5', '1024x1536', webp, 0.2],
    ['gpt-image-1.5-2025-12-16', '1024x1024', webp, 0.133],
    ['chatgpt-image-latest', '1024x1024', { quality: 'low' }, 0.009],
    ['gpt-image-2', '1024x1024', { quality: 'low' }, 0.006],
    ['gpt-image-2', '1024x1536', { quality: 'medium' }, 0.041],
    ['gpt-image-2', '1536x1024', { quality: 'high', n: 2 }, 0.33],
    ['gpt-image-2-2026-04-21', '1024x1024', opaque, 0.211],
    ['gpt-image-2', '2048x1152', opaque, undefined],
    ['gpt-image-2', '1024x1024', {}, undefined],
    ['gpt-image-2', '1024x1024', { quality: 'auto' }, undefined],
    ['gpt-image-2', 'auto', {}, undefined],
    ['gpt-image-2', '1024x640', {}, undefined],
    ['gpt-image-2', '3840x2160', {}, undefined],
    ['gpt-image-2', '1536x512', {}, undefined],
    ['gpt-image-2.5-sunburst', '1024x1024', { quality: 'low' }, undefined],
  ] as const)(
    'generates %s %s with %j and estimates %s without usage',
    async (model, size, options, estimate) => {
      const n = 'n' in options ? options.n : 1;
      fetchImage.mockResolvedValueOnce(Response.json({ data: Array(n).fill(pixels.data[0]) }));
      const result = await create(model, { size, ...options } as Config).callApi(prompt);
      expect(await request().json()).toEqual({ model, prompt, n, size, ...options });
      const mimeType = 'output_format' in options ? 'image/' + options.output_format : 'image/png';
      const data = 'data:' + mimeType + ';base64,AA==';
      expect(result).toMatchObject({
        output: data,
        images: Array(n).fill({ data, mimeType }),
        isBase64: true,
        format: 'json',
      });
      if (estimate === undefined) {
        expect(result).not.toHaveProperty('cost');
      } else {
        expect(result.cost).toBe(estimate);
      }
    },
  );

  it.each([
    ['gpt-image-2', 'low', 'opaque'],
    ['gpt-image-2.5-sunburst', 'max', 'transparent'],
    ['gpt-image-2.5-sunburst-2026-09-08', 'max', 'transparent'],
    ['gpt-image-2.5-flare', 'xhigh', 'transparent'],
    ['gpt-image-2.5-flare-2026-09-08', 'max', 'transparent'],
  ] as const)(
    'sends %s at %s quality and bills mixed usage once across replay',
    async (model, quality, background) => {
      const mixed = {
        ...usage,
        input_tokens_details: {
          text_tokens: 4,
          image_tokens: 8,
          cached_tokens: 3,
          cached_tokens_details: { text_tokens: 1, image_tokens: 2 },
        },
      };
      fetchImage.mockResolvedValueOnce(Response.json({ ...pixels, usage: mixed }));
      const config = {
        model,
        size: '1536x864',
        quality,
        background,
        output_format: 'webp',
        output_compression: 80,
      };
      const image = await loadApiProvider('openai:image:gpt-image-2', {
        options: { config: { apiKey: 'test-key' } },
      });
      const call = () =>
        image.callApi(prompt, { prompt: { raw: prompt, label: 'mug', config }, vars: {} });
      await withCacheEnabled(true, async () => {
        const result = await call();
        expect(request().headers.get('x-openai-originator')).toBe('promptfoo');
        expect(await request().json()).toEqual({ prompt, n: 1, ...config });
        expect(result).toMatchObject({
          cached: false,
          output: 'data:image/webp;base64,AA==',
          metadata: { usage: mixed },
          tokenUsage: { prompt: 12, completion: 34, total: 46, numRequests: 1 },
        });
        expect(result.cost).toBeCloseTo(0.00108825, 12);
        expect(await call()).toMatchObject({
          cached: true,
          cost: 0,
          output: 'data:image/webp;base64,AA==',
          tokenUsage: { cached: 46, total: 46 },
        });
        expect(fetchImage).toHaveBeenCalledOnce();
      });
    },
  );

  it('uses historical chatgpt-image-latest rates and returns JPEG assets on a gateway', async () => {
    fetchImage.mockResolvedValue(
      Response.json({
        data: [{ b64_json: 'AA==' }, { b64_json: 'AQI=' }],
        usage: { ...usage, output_tokens_details: { text_tokens: 0, image_tokens: 34 } },
      }),
    );
    const result = await create('chatgpt-image-latest', {
      quality: 'high',
      n: 2,
      output_format: 'jpeg',
      size: 'auto',
    }).callApi(prompt);
    expect(request().url).toBe('https://gateway.example/v1/images/generations');
    expect(await request().json()).toEqual({
      model: 'chatgpt-image-latest',
      quality: 'high',
      output_format: 'jpeg',
      size: 'auto',
      prompt,
      n: 2,
    });
    expect(result).toMatchObject({
      output: 'data:image/jpeg;base64,AA==',
      images: [
        { data: 'data:image/jpeg;base64,AA==', mimeType: 'image/jpeg' },
        { data: 'data:image/jpeg;base64,AQI=', mimeType: 'image/jpeg' },
      ],
    });
    expect(result.cost).toBeCloseTo(0.001148, 12);
  });
});

describe('GPT Image 2.6 edits and generation', () => {
  const flare = 'gpt-image-2.6-flare';
  const sunburst = 'gpt-image-2.6-sunburst';
  const images = [{ file_id: 'file-source' }, { image_url: 'https://example.com/reference.webp' }];
  const overlay = { image_url: 'data:image/png;base64,cG5n' };

  it.each(['markup', 'mask'] as const)(
    'sends both edit references and %s without storing the image',
    async (field) => {
      fetchImage
        .mockResolvedValueOnce(Response.json(pixels))
        .mockResolvedValueOnce(Response.json({ data: [{ b64_json: 'AQI=' }] }));
      const config = { images, complexity: 'low', [field]: overlay } as const;
      const image = create(sunburst, { operation: 'edit', ...config });
      await withCacheEnabled(true, async () => {
        const first = await image.callApi(prompt);
        expect(request().url).toBe('https://api.openai.com/v1/images/edits');
        expect(request().method).toBe('POST');
        expect(await request().json()).toEqual({
          model: sunburst,
          prompt,
          n: 1,
          size: 'auto',
          ...config,
        });
        expect(first.images).toEqual([
          { data: 'data:image/png;base64,AA==', mimeType: 'image/png' },
        ]);
        expect((await image.callApi(prompt)).output).toBe('data:image/png;base64,AQI=');
      });
    },
  );

  it.each([
    [{ operation: 'generation', markup: overlay }, 'operation: edit'],
    [{ images: [] }, 'images'],
    [{ images: Array(17).fill(images[0]) }, 'images'],
    [
      { images: [{ file_id: 'file-source', image_url: 'https://example.com/image.png' }] },
      'images',
    ],
    [{ images: [{ image_url: 'file:///tmp/source.png' }] }, 'images'],
    [{ markup: { image_url: 'data:image/webp;base64,d2VicA==' } }, 'PNG'],
    [{ mask: overlay, markup: overlay }, 'markup or mask'],
    [{ input_fidelity: 'high' }, 'input_fidelity'],
    [{ output_format: 'svg' }, 'generation'],
    [{ output_format: 'gif' }, 'generation'],
  ] as const)('rejects invalid edit inputs %j before dispatch', async (overrides, error) => {
    const config = { operation: 'edit', images, ...overrides };
    const result = await create(flare).callApi(prompt, {
      prompt: { raw: prompt, label: 'edit', config },
      vars: {},
    });
    expect(result.error).toContain(error);
    expect(fetchImage).not.toHaveBeenCalled();
  });

  it.each([
    [
      flare,
      {
        output_format: 'gif',
        quality: 'medium',
        complexity: 'low',
        frame_count: 9,
        frame_duration_ms: 200,
      },
      'image/gif',
      0.00108,
    ],
    [sunburst, { output_format: 'svg', complexity: 'high' }, 'image/svg+xml', undefined],
  ] as const)(
    'generates %s with %j and returns %s with cost %s',
    async (model, config, mimeType, cost) => {
      fetchImage.mockResolvedValueOnce(Response.json({ ...pixels, usage }));
      const result = await create(model, config).callApi(prompt);
      expect(request().url).toBe('https://api.openai.com/v1/images/generations');
      expect(await request().json()).toEqual({
        model,
        prompt,
        n: 1,
        size: config.output_format === 'gif' ? 'auto' : '1024x1024',
        ...config,
      });
      const data = 'data:' + mimeType + ';base64,AA==';
      expect(result).toMatchObject({
        output: data,
        images: [{ data, mimeType }],
        metadata: { usage },
        tokenUsage: { prompt: 12, completion: 34, total: 46 },
      });
      if (cost === undefined) {
        expect(result).not.toHaveProperty('cost');
      } else {
        expect(result.cost).toBeCloseTo(cost, 12);
      }
    },
  );

  it.each([
    [{ complexity: 'auto' }, 'complexity'],
    [{ output_format: 'gif', frame_count: 1 }, 'frame_count'],
    [{ output_format: 'gif', frame_count: 65 }, 'frame_count'],
    [{ output_format: 'gif', frame_count: 2.5 }, 'frame_count'],
    [{ output_format: 'gif', frame_duration_ms: 19 }, 'frame_duration_ms'],
    [{ output_format: 'gif', frame_duration_ms: 2001 }, 'frame_duration_ms'],
    [{ output_format: 'png', frame_count: 2 }, 'require output_format: "gif"'],
    [{ output_format: 'svg', n: 2 }, 'SVG output requires n: 1'],
    [{ output_format: 'gif', output_compression: 50 }, 'output_compression'],
    [{ output_format: 'svg', prompt_rewriter: true }, 'prompt_rewriter'],
  ] as const)('rejects invalid generation options %j before dispatch', async (config, reason) => {
    const result = await create(flare).callApi(prompt, {
      prompt: { raw: prompt, label: 'image', config },
      vars: {},
    });
    expect(result).toEqual({ error: expect.stringContaining(reason) });
    expect(fetchImage).not.toHaveBeenCalled();
  });

  it.each([
    { output_format: 'gif' },
    { output_format: 'svg' },
    { complexity: 'medium' },
    { frame_duration_ms: 200 },
  ] as const)('rejects 2.6-only controls on GPT Image 2.5: %j', async (config) => {
    expect(await create('gpt-image-2.5-sunburst', config).callApi(prompt)).toEqual({
      error: expect.any(String),
    });
    expect(fetchImage).not.toHaveBeenCalled();
  });
});

describe('image cache', () => {
  it('keeps the image diagnostic when eviction fails and retrieves fresh pixels after recovery', async () => {
    const image = create('gpt-image-2.5-flare');
    fetchImage
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json(pixels));
    await withCacheEnabled(true, async () => {
      vi.spyOn(getCache(), 'del').mockRejectedValueOnce(new Error('Cache unavailable'));
      expect((await image.callApi(prompt)).error).toContain('No base64 image data found');
      expect((await image.callApi(prompt)).error).toContain('No base64 image data found');
      expect((await image.callApi(prompt)).output).toBe('data:image/png;base64,AA==');
    });
  });

  const publicGateway = {
    useDefaultApiKey: false,
    apiBaseUrl: 'https://gateway.example/v1',
    apiKeyRequired: false,
  };
  it('caches estimates and image data for a public gateway without an OpenAI key', async () => {
    const image = new OpenAiImageProvider('dall-e-3', { config: publicGateway });
    fetchImage.mockResolvedValueOnce(Response.json({ data: [{ url }] }));
    await withCacheEnabled(true, async () => {
      expect((await image.callApi(prompt)).cost).toBe(0.04);
      expect(request().url).toBe('https://gateway.example/v1/images/generations');
      expect(request().headers.has('Authorization')).toBe(false);
      expect(await image.callApi(prompt)).toMatchObject({
        cached: true,
        cost: 0,
        output: '![A (blue) mug on a table](' + url + ')',
        images: [{ data: url, mimeType: 'image/png' }],
      });
      expect(fetchImage).toHaveBeenCalledOnce();
    });
  });

  it.each([
    [{ ...publicGateway, apiBaseUrl: 'https://gateway.example/v1?api_key=tenant-secret' }, prompt],
    [
      {
        ...publicGateway,
        apiBaseUrl: 'https://gateway.example/v1/token_privateTenantCredential123',
      },
      prompt,
    ],
    [{ ...publicGateway, apiKey: 'test-key' }, prompt],
    [{ ...publicGateway, headers: { 'X-Route': 'Bearer tenant-secret' } }, prompt],
    [{ apiKey: 'test-key' }, 'Render this key: sk-proj-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
  ] as const)(
    'bypasses storage for private configuration %j and prompt %s',
    async (config, text) => {
      fetchImage
        .mockResolvedValueOnce(Response.json(pixels))
        .mockResolvedValueOnce(Response.json({ data: [{ b64_json: 'Ag==' }] }));
      const image = new OpenAiImageProvider('gpt-image-2.5-flare', { config });
      const write = vi.spyOn(getCache(), 'set');
      await withCacheEnabled(true, async () => {
        expect((await image.callApi(text)).output).toBe('data:image/png;base64,AA==');
        expect((await image.callApi(text)).output).toBe('data:image/png;base64,Ag==');
        expect(write).not.toHaveBeenCalled();
      });
    },
  );
});

describe('image request failures', () => {
  it.each([undefined, 'IMAGE_API_KEY'])(
    'names the missing credential (%s) before dispatch',
    async (apiKeyEnvar) => {
      vi.stubEnv('IMAGE_API_KEY', undefined);
      const provider = new OpenAiImageProvider('gpt-image-2.5-flare', { config: { apiKeyEnvar } });
      await expect(provider.callApi(prompt)).rejects.toThrow(apiKeyEnvar ?? 'OPENAI_API_KEY');
      expect(fetchImage).not.toHaveBeenCalled();
    },
  );
  it.each([
    ['gpt-5.3-codex-spark', 'only available through openai:codex-sdk'],
    ['gpt-image-1.5', 'has been retired'],
  ])('rejects the per-prompt model %s before dispatch', async (model, error) => {
    await expect(
      create('gpt-image-2.6-flare').callApi(prompt, {
        prompt: { raw: prompt, label: 'mug', config: { model } },
        vars: {},
      }),
    ).rejects.toThrow(error);
    expect(fetchImage).not.toHaveBeenCalled();
  });
  it.each([
    ['dall-e-2', { size: '1792x1024' }, 'for DALL-E 2'],
    ['dall-e-3', { size: '512x512' }, 'for DALL-E 3'],
    ['dall-e-3', { n: 2 }, 'must be 1'],
    ['dall-e-3', { operation: 'variation' }, "'variation' operations"],
    ['chatgpt-image-latest', { size: '512x512' }, 'for GPT Image 1.5'],
    ['gpt-image-1', { size: '512x512' }, 'for GPT Image 1'],
    ['gpt-image-1-mini', { size: '512x512' }, 'for GPT Image 1 Mini'],
    ['gpt-image-1.5', { quality: 'max' }, 'Invalid quality'],
    ['gpt-image-1', { background: 'transparent', output_format: 'jpeg' }, 'jpeg'],
    ['gpt-image-2.5-flare', { background: 'transparent', output_format: 'jpeg' }, 'jpeg'],
    ['gpt-image-2.5-flare', { quality: 'ultra' }, 'Invalid quality'],
    ['gpt-image-2.5-flare', { size: '4096x4096' }, 'Invalid size'],
    ['gpt-image-2', { size: '512x512' }, 'for GPT Image 2'],
    ['gpt-image-2', { size: '1024x624' }, 'Invalid size'],
    ['gpt-image-2', { size: '3840x2176' }, 'Invalid size'],
    ['gpt-image-2', { size: '3856x2048' }, 'Invalid size'],
    ['gpt-image-2', { size: '1552x512' }, 'Invalid size'],
    ['gpt-image-2', { size: '1024x1000' }, 'Invalid size'],
    ['gpt-image-2', { size: '1000x1024' }, 'Invalid size'],
    ['gpt-image-2', { quality: 'max' }, 'Invalid quality'],
    ['gpt-image-2', { output_format: 'avif' }, 'Invalid output_format'],
    ['gpt-image-2', { moderation: 'strict' }, 'Invalid moderation'],
    ['gpt-image-2', { n: 0 }, 'positive integer'],
    ['gpt-image-2', { n: 11 }, 'between 1 and 10'],
    ['gpt-image-2', { background: 'transparent' }, 'transparent'],
    ['gpt-image-2', { background: 'blue' }, 'Invalid background'],
    ['gpt-image-2', { output_compression: 50, output_format: 'png' }, 'jpeg'],
    ['gpt-image-2', { output_compression: 101, output_format: 'webp' }, 'between 0 and 100'],
    ['gpt-image-2', { stream: true }, 'Streaming image generation'],
    ['gpt-image-2', { partial_images: 1 }, 'partial_images'],
    ['gpt-image-2', { image: 'file://input.png' }, 'edit/reference inputs'],
  ] as const)('rejects %s settings %j before dispatch', async (model, config, detail) => {
    expect((await create(model, config as Config).callApi(prompt)).error).toContain(detail);
    expect(fetchImage).not.toHaveBeenCalled();
  });
  it.each([
    ['dall-e-3', { error: { message: 'Bad prompt' } }, 'Bad prompt'],
    ['dall-e-3', { data: [{}] }, 'No image URL'],
    ['gpt-image-1', { data: [{}] }, 'No base64 image data'],
    ['dall-e-3', {}, 'No image URL found in response'],
    ['dall-e-3', { data: { data: 'not-an-array' } }, 'No image URL found in response'],
  ] as const)('returns a diagnostic for malformed %s payload %j', async (model, data, detail) => {
    fetchImage.mockResolvedValueOnce(Response.json(data));
    const result = await create(model).callApi(prompt);
    expect(result.error).toContain(detail);
    expect(result.error).not.toContain('TypeError');
  });
  it('preserves HTTP status and transport errors', async () => {
    fetchImage
      .mockResolvedValueOnce(
        Response.json(
          { message: 'try later' },
          { status: 500, statusText: 'Internal Server Error' },
        ),
      )
      .mockResolvedValueOnce(
        Response.json('Invalid image', { status: 400, statusText: 'Bad Request' }),
      )
      .mockRejectedValueOnce(new Error('offline'));
    const image = create('gpt-image-2');
    const call = () => withFetchRetryContext(0, () => image.callApi(prompt));
    expect((await call()).error).toMatch(/500 Internal Server Error.*try later/s);
    expect((await call()).error).toContain('400 Bad Request\nInvalid image');
    expect((await call()).error).toContain('offline');
  });
});
