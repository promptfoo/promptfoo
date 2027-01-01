import { aroundEach, describe, expect, it, onTestFinished } from 'vitest';
import { AzureImageProvider } from '../../../src/providers/azure/image';
import { createDeferred, mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { holdRequest, withCompletedCache } from '../openai/shared';

import type { AzureImageOptions } from '../../../src/providers/azure/types';

const http = mockHttp('AZURE_');
aroundEach(withCompletedCache);

function provider(config: AzureImageOptions = {}) {
  return new AzureImageProvider('studio', {
    config: { apiHost: 'images.example', apiKey: 'key', ...config },
  });
}
const image = { data: [{ b64_json: 'YWJj', revised_prompt: 'red cube' }] };
const png = 'data:image/png;base64,YWJj';

describe('Azure MAI images', () => {
  it('sends prompt overrides to the deployed model and bills text, image and output tokens once', async () => {
    http.mockResolvedValueOnce(
      Response.json({
        ...image,
        model: 'MAI-Image-2.5',
        size: '768x1024',
        inference_time_sec: 0.5,
        usage: { num_input_text_tokens: 75, num_input_image_tokens: 25, num_output_tokens: 1024 },
      }),
    );
    const p = provider({
      model: 'MAI-Image-2.5',
      passthrough: { seed: 42 },
      headers: { 'x-tenant': 'base' },
    });
    const draw = () =>
      p.callApi('cube', {
        vars: {},
        prompt: {
          raw: 'cube',
          label: 'cube',
          config: { width: 768, headers: { 'x-tenant': 'qa' } },
        },
      });
    const fresh = await draw();
    expect(fresh).toMatchObject({
      output: png,
      images: [{ data: png, mimeType: 'image/png' }],
      isBase64: true,
      cached: false,
      metadata: {
        model: 'MAI-Image-2.5',
        size: '768x1024',
        revisedPrompt: 'red cube',
        inferenceTimeSec: 0.5,
      },
      tokenUsage: { prompt: 100, completion: 1024, total: 1124, numRequests: 1 },
    });
    expect(fresh.cost).toBeCloseTo(0.034292, 12);
    const replay = await draw();
    expect(replay).toMatchObject({ output: png, cached: true, cost: 0 });
    expect(replay.tokenUsage).toEqual({ cached: 1124, total: 1124 });
    expect(http).toHaveBeenCalledOnce();
    const [req] = http.mock.calls[0];
    expect(req.url).toBe('https://images.example/mai/v1/images/generations');
    expect(req.method).toBe('POST');
    expect(Object.fromEntries(req.headers)).toMatchObject({
      'content-type': 'application/json',
      'api-key': 'key',
      'x-tenant': 'qa',
    });
    expect(await req.json()).toEqual({
      model: 'studio',
      prompt: 'cube',
      width: 768,
      height: 1024,
      seed: 42,
    });
  });

  it('does not dispatch a cancelled image request', async () => {
    const reason = new DOMException('Stop generation', 'AbortError');
    await expect(
      provider().callApi('cube', undefined, { abortSignal: AbortSignal.abort(reason) }),
    ).rejects.toBe(reason);
    expect(http).not.toHaveBeenCalled();
  });

  it('cancels one caller while another awaits the same authentication', async () => {
    const auth = createDeferred<Record<string, string>>();
    class SlowAuthProvider extends AzureImageProvider {
      override getAuthHeaders() {
        return auth.promise;
      }
    }
    const p = new SlowAuthProvider('studio', { config: { apiHost: 'images.example' } });
    const controller = new AbortController();
    const cancelled = p.callApi('cube', undefined, { abortSignal: controller.signal });
    const active = p.callApi('sphere');
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    expect(http).not.toHaveBeenCalled();

    http.mockResolvedValueOnce(Response.json(image));
    auth.resolve({ 'api-key': 'key' });
    expect(await active).toMatchObject({ output: png });
    expect(http).toHaveBeenCalledOnce();
    expect(await http.mock.calls[0][0].json()).toMatchObject({ prompt: 'sphere' });
  });

  it('aborts an in-flight image request and lets a later call generate the same prompt', async () => {
    const p = provider();
    const held = holdRequest(http);
    const controller = new AbortController();
    const pending = p.callApi('cube', undefined, { abortSignal: controller.signal });
    const signal = await held.started;
    const reason = new Error('Stop generation');
    controller.abort(reason);
    held.reply(image);

    await expect(pending).rejects.toMatchObject({ name: 'AbortError', cause: reason });
    expect(signal.aborted).toBe(true);
    http.mockResolvedValueOnce(Response.json(image));
    expect(await p.callApi('cube')).toMatchObject({ output: png, cached: false });
    expect(http).toHaveBeenCalledTimes(2);
  });

  it.each([200, 403])('retains a completed HTTP %i diagnostic on late abort', async (status) => {
    const controller = new AbortController();
    const response = Response.json(
      { error: { code: 'refused', message: 'image policy' } },
      { status },
    );
    const read = response.text.bind(response);
    response.text = async () => {
      const text = await read();
      controller.abort();
      return text;
    };
    http.mockResolvedValueOnce(response);
    const result = await provider().callApi('cube', undefined, { abortSignal: controller.signal });
    expect(result.error).toBe('API response error: refused image policy');
    expect(http).toHaveBeenCalledOnce();
  });

  it('prices legacy top-level usage', async () => {
    http.mockResolvedValueOnce(Response.json({ ...image, num_output_tokens: 512 }));
    const result = await provider({ model: 'MAI-Image-2.5' }).callApi('cube');
    expect(result.tokenUsage).toEqual({ prompt: 0, completion: 512, total: 512, numRequests: 1 });
    expect(result.cost).toBeCloseTo(0.016896, 12);
  });

  it('reports usage for an unpriced deployment at the minimum image size', async () => {
    http.mockResolvedValueOnce(Response.json({ ...image, usage: { num_output_tokens: 17 } }));
    const result = await provider({ width: 768, height: 768 }).callApi('cube');
    expect(result.tokenUsage, result.error).toMatchObject({ total: 17, completion: 17 });
    expect(result.cost).toBeUndefined();
  });

  it.each([
    [0, 1024, 'at least 768'],
    [1024, 0, 'at least 768'],
    [767, 1024, 'at least 768'],
    [1024, 767, 'at least 768'],
    [1024, 1025, 'must not exceed'],
    [768.5, 1024, 'integers'],
  ] as const)('rejects %i by %i before dispatch', async (width, height, message) => {
    expect((await provider({ width, height }).callApi('cube')).error).toContain(message);
    expect(http).not.toHaveBeenCalled();
  });

  it('redacts image bytes in a malformed success and allows recovery on the same request', async () => {
    http
      .mockResolvedValueOnce(
        Response.json({ data: [{}, { b64_json: 'a'.repeat(5000), revised_prompt: 'partial' }] }),
      )
      .mockResolvedValueOnce(Response.json(image));
    const p = provider();
    const { error } = await p.callApi('cube');
    expect(error).toContain('No image data found');
    expect(error).toContain('partial');
    expect(error).toContain('5000 base64 chars');
    expect(error).not.toContain('aaaa');
    expect(await p.callApi('cube')).toMatchObject({ output: png, cached: false });
  });

  it('reports a structured service diagnostic', async () => {
    http.mockResolvedValueOnce(
      Response.json({ error: { code: 'bad_size', message: 'invalid width' } }, { status: 400 }),
    );
    expect((await provider().callApi('cube')).error).toContain('bad_size invalid width');
  });

  it.each([
    [400, 'Bad Request'],
    [502, 'Bad Gateway'],
  ] as const)('retains status and response details on HTTP %i', async (status, statusText) => {
    onTestFinished(mockProcessEnv({ PROMPTFOO_RETRY_5XX: 'false' }));
    http.mockResolvedValueOnce(Response.json('upstream refused', { status, statusText }));
    const { error } = await provider().callApi('cube');
    expect(error).toContain(`${status} ${statusText}`);
    expect(error).toContain('upstream refused');
  });
});
