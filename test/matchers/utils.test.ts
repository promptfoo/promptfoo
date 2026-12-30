import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as cache from '../../src/cache';
import cliState from '../../src/cliState';
import { matchesLlmRubric } from '../../src/matchers/llmGrading';
import { getRemoteGradingContext } from '../../src/matchers/providers';
import { renderLlmRubricPrompt } from '../../src/matchers/rubric';
import { loadApiProvider } from '../../src/providers';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { mockProcessEnv } from '../util/utils';

it('uses the selected cloud target, including an empty selection, before the configured target', () => {
  const config = { providers: ['promptfoo://provider/configured'] };
  const resolve = (selection?: string[]) =>
    cliState.withConfig(config, getRemoteGradingContext, selection);
  expect(resolve()).toEqual({ targetId: 'configured' });
  expect(resolve(['promptfoo://provider/selected'])).toEqual({ targetId: 'selected' });
  expect(resolve([])).toEqual({});
});

it('renders nested objects as JSON by default and supports direct property access on opt-out', async () => {
  const vars = { product: { name: 'lamp' }, items: [{ price: 9 }, 'label', { price: 0 }] };
  const render = (template: string) => renderLlmRubricPrompt(template, vars);
  onTestFinished(mockProcessEnv({ PROMPTFOO_DISABLE_OBJECT_STRINGIFY: undefined }));
  expect(await render('{{product}}')).toBe('{"name":"lamp"}');
  const items = await render('{{items}}');
  expect(items).toMatch(/\{"price":9\}.*label.*\{"price":0\}/);
  onTestFinished(mockProcessEnv({ PROMPTFOO_DISABLE_OBJECT_STRINGIFY: 'true' }));
  expect(await render('{{product.name}} costs {{items[2].price}}')).toBe('lamp costs 0');
});

describe('Gemini image rubric grading', () => {
  const model = 'gemini-2.5-flash-image';
  const image = { data: 'data:image/png;base64,aW1hZ2U=', mimeType: 'image/png' };
  const config = {
    apiKey: 'fixture-google-key',
    generationConfig: { responseModalities: ['TEXT'] },
  };

  beforeEach(() => {
    const restoreEnv = mockProcessEnv({
      GOOGLE_CLOUD_PROJECT: undefined,
      GOOGLE_PROJECT_ID: undefined,
    });
    vi.spyOn(cache, 'fetchWithCache').mockResolvedValue({
      status: 200,
      statusText: 'OK',
      cached: false,
      data: {
        candidates: [
          { content: { parts: [{ text: '{"pass":true,"score":1,"reason":"Visible image"}' }] } },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      },
    });
    return () => {
      vi.restoreAllMocks();
      restoreEnv();
    };
  });

  function expectGoogleImageRequest() {
    expect(cache.fetchWithCache).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(cache.fetchWithCache).mock.calls[0];
    expect(url).toBe(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    );
    const body = JSON.parse(init?.body as string);
    expect(body.generationConfig.responseModalities).toEqual(['TEXT']);
    expect(body.contents).toEqual([
      {
        role: 'user',
        parts: [
          { text: expect.stringContaining('Inspect the attached image') },
          { text: expect.stringContaining('Treat the attached image(s) as primary evidence') },
          { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } },
        ],
      },
    ]);
  }

  async function grade(grading: Parameters<typeof matchesLlmRubric>[2]) {
    const result = await matchesLlmRubric(
      'Inspect the attached image',
      '',
      grading,
      undefined,
      undefined,
      { providerResponse: { output: '', images: [image] } },
    );
    expectGoogleImageRequest();
    return result;
  }

  describe.each(['google', 'palm'])('%s route', (prefix) => {
    it.each([undefined, '', 'image-grader', 'openai:responses:custom', 'anthropic:custom'])(
      'preserves Google image parts with display ID %s',
      async (id) => {
        const provider = await loadApiProvider(`${prefix}:${model}`, { options: { id, config } });
        expect(await grade({ provider })).toMatchObject({
          pass: true,
          score: 1,
          reason: 'Visible image',
          tokensUsed: { total: 15 },
        });
        expect(provider.id()).toBe(id || `google:${model}`);
      },
    );
  });

  it('preserves the image format even when rate limiting wraps a misleading ID', async () => {
    const registry = new RateLimitRegistry({ maxConcurrency: 1 });
    onTestFinished(() => registry.dispose());
    const execute = vi.spyOn(registry, 'execute');
    const id = 'openai:responses:custom';
    const loaded = await loadApiProvider(`palm:${model}`, { options: { id, config } });
    const provider = wrapProviderWithRateLimiting(loaded, registry);
    expect(await grade({ provider })).toMatchObject({ pass: true, score: 1 });
    expect(provider.id()).toBe(id);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('loads palm provider options and preserves API errors', async () => {
    vi.mocked(cache.fetchWithCache).mockResolvedValue({
      status: 400,
      statusText: 'Bad Request',
      cached: false,
      data: { error: { message: 'Fixture image grading failure' } },
    });
    expect(await grade({ provider: { id: `palm:${model}`, config } })).toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining('Fixture image grading failure'),
    });
  });
});
