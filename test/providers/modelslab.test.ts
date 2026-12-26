import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import {
  getShareAuthorizedBlob,
  resetBlobStorageProvider,
  setBlobStorageProvider,
} from '../../src/blobs';
import { FilesystemBlobStorageProvider } from '../../src/blobs/filesystemProvider';
import { clearCache, withCacheEnabled } from '../../src/cache';
import { getDb } from '../../src/database';
import { blobReferencesTable } from '../../src/database/tables';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { ModelsLabImageProvider } from '../../src/providers/modelslab';
import { withFetchRetryContext } from '../../src/util/fetch/retryContext';
import { clearEvalTables } from '../util/evalDb';
import { createDeferred, createTempDir, removeTempDir } from '../util/utils';

const api = 'https://modelslab.com/api/v6/images';
const image = 'https://cdn.example/image.jpg';
const done = { status: 'success', output: [image] };
const processing = { status: 'processing', id: 42 };
const target = new ModelsLabImageProvider('flux', { env: { MODELSLAB_API_KEY: 'scoped' } });
const expected = '![draw](' + image + ')';
const fetch = vi.fn<typeof globalThis.fetch>();

beforeEach(() => {
  vi.stubEnv('MODELSLAB_API_KEY', 'ambient');
  vi.stubEnv('PROMPTFOO_INLINE_MEDIA', 'true');
  fetch.mockReset().mockRejectedValue(new Error('unexpected request'));
  vi.stubGlobal('fetch', fetch);
});
afterEach(async () => {
  await clearCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function respond(data: unknown, status = 200) {
  fetch.mockResolvedValueOnce(Response.json(data, { status }));
}
function request(index: number, path: string) {
  const [url, opts] = fetch.mock.calls[index];
  expect(String(url)).toBe(api + path);
  expect(opts?.method).toBe('POST');
  expect(new Headers(opts?.headers).get('content-type')).toBe('application/json');
  return JSON.parse(String(opts?.body));
}
it('sends the scoped credential and defaults on each generation', async () => {
  const run = () => withCacheEnabled(true, () => target.callApi('draw'));
  expect(target.id()).toBe('modelslab:image:flux');
  respond(done);
  respond({ ...done, output: [image + '2'] });
  expect(await run()).toEqual({ output: expected, cached: false });
  expect(request(0, '/text2img')).toEqual({
    key: 'scoped',
    model_id: 'flux',
    prompt: 'draw',
    width: 512,
    height: 512,
    num_inference_steps: 30,
    guidance_scale: 7.5,
    samples: 1,
    safety_checker: 'no',
    enhance_prompt: 'no',
  });
  expect(await run()).toEqual({
    output: '![draw](' + image + '2)',
    cached: false,
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('uses prompt controls and sanitizes only the markdown label', async () => {
  const prompt = '[red]\r\n' + 'b'.repeat(51);
  const provider = new ModelsLabImageProvider('flux', {
    id: 'art',
    config: {
      apiKey: 'explicit',
      width: 640,
      height: 384,
      guidance_scale: 8,
      num_inference_steps: 12,
      samples: 2,
      negative_prompt: 'blur',
      safety_checker: 'yes',
      enhance_prompt: 'yes',
    },
    env: { MODELSLAB_API_KEY: 'scoped' },
  });
  respond({ ...done, output: [image, 'https://cdn.example/unused'] });
  expect(provider.id()).toBe('art');
  const result = await provider.callApi(prompt, {
    vars: {},
    prompt: { raw: prompt, label: 'test', config: { width: 768, guidance_scale: 0, seed: 0 } },
  });
  expect(request(0, '/text2img')).toEqual({
    key: 'explicit',
    model_id: 'flux',
    prompt,
    width: 768,
    height: 384,
    guidance_scale: 0,
    seed: 0,
    num_inference_steps: 12,
    samples: 2,
    negative_prompt: 'blur',
    safety_checker: 'yes',
    enhance_prompt: 'yes',
  });
  expect(result.output).toBe('![(red) ' + 'b'.repeat(41) + '...](' + image + ')');
});

it('polls the selected job after each interval, retrying an unreadable response', async () => {
  vi.useFakeTimers();
  respond({ ...processing, request_id: 'selected' });
  respond(processing);
  fetch.mockRejectedValueOnce(new Error('temporary failure'));
  respond(done);
  const pending = withCacheEnabled(true, () =>
    withFetchRetryContext(0, () => target.callApi('draw')),
  );
  for (let i = 1; i <= 3; i++) {
    await vi.advanceTimersByTimeAsync(2999);
    expect(fetch).toHaveBeenCalledTimes(i);
    await vi.advanceTimersByTimeAsync(1);
    expect(request(i, '/fetch/selected')).toEqual({ key: 'scoped' });
  }
  expect(await pending).toEqual({ cached: false, output: expected });
});

it('uses the numeric fallback and stops on a terminal job error', async () => {
  vi.useFakeTimers();
  respond(processing);
  respond({ status: 'error', message: 'job declined' });
  const result = target.callApi('draw');
  await vi.advanceTimersByTimeAsync(3000);
  expect(request(1, '/fetch/42')).toEqual({ key: 'scoped' });
  expect((await result).error).toContain('job declined');
});

it('bounds a pending job to sixty polls', async () => {
  vi.useFakeTimers();
  fetch.mockImplementation(async () => Response.json(processing));
  const pending = withFetchRetryContext(0, () => target.callApi('draw'));
  await vi.advanceTimersByTimeAsync(180000);
  expect(fetch).toHaveBeenCalledTimes(61);
  expect((await pending).error).toContain('timed out after 180s');
});

it.each([
  [{ status: 'error', message: 'invalid key' }, 400, 'invalid key'],
  [{ status: 'error', message: 'server error' }, 500, 'server error'],
  [{ status: 'success', output: [] }, 200, 'no image URLs'],
  [{ status: 'other' }, 200, 'Unexpected ModelsLab response status: other'],
] as const)('reports %j', async (data, status, message) => {
  vi.stubEnv('PROMPTFOO_RETRY_5XX', 'false');
  respond(data, status);
  expect((await target.callApi('draw')).error).toContain(message);
});

it('reports a missing credential before submitting and preserves a submission failure', async () => {
  vi.stubEnv('MODELSLAB_API_KEY', undefined);
  expect((await new ModelsLabImageProvider('flux').callApi('draw')).error).toContain(
    'MODELSLAB_API_KEY',
  );
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockRejectedValue(new Error('unavailable region'));
  expect((await withFetchRetryContext(0, () => target.callApi('draw'))).error).toContain(
    'unavailable region',
  );
});

it('stores the downloaded bytes and authorizes the asset for its own eval', async () => {
  vi.stubEnv('PROMPTFOO_INLINE_MEDIA', 'false');
  await runDbMigrations();
  await clearEvalTables();
  const dir = createTempDir();
  setBlobStorageProvider(new FilesystemBlobStorageProvider({ basePath: dir }));
  onTestFinished(() => {
    resetBlobStorageProvider();
    removeTempDir(dir);
  });
  const record = await Eval.create({}, []);
  const bytes = new Uint8Array([0xff, 0xd8, 0, 42]);
  respond(done);
  fetch.mockResolvedValueOnce(
    new Response(bytes, { headers: { 'content-type': 'image/jpeg; charset=binary' } }),
  );
  const result = await target.callApi('draw', {
    evaluationId: record.id,
    promptIdx: 2,
    testIdx: 1,
    vars: {},
    prompt: { raw: 'draw', label: 'title' },
  });
  const hash = result.metadata?.blobHash;
  expect(hash).toBeTruthy();
  expect(result.metadata?.blobRef).toMatchObject({ hash, uri: 'promptfoo://blob/' + hash });
  expect(result.output).toBe('![draw](promptfoo://blob/' + hash + ')');
  expect(String(fetch.mock.calls[1][0])).toBe(image);
  expect(await getShareAuthorizedBlob(hash, record.id)).toMatchObject({
    data: Buffer.from(bytes),
    metadata: { mimeType: 'image/jpeg' },
  });
  const rows = await (await getDb()).select().from(blobReferencesTable);
  expect(rows).toContainEqual(
    expect.objectContaining({
      blobHash: hash,
      evalId: record.id,
      promptIdx: 2,
      testIdx: 1,
      location: 'response.output',
      kind: 'image',
    }),
  );
});

it('uses the original URL when the image is unavailable', async () => {
  vi.stubEnv('PROMPTFOO_INLINE_MEDIA', 'false');
  respond(done);
  fetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect(await target.callApi('draw')).toEqual({ output: expected, cached: false });
});

it('does not submit a job when already cancelled', async () => {
  respond(done);
  const reason = new Error('evaluation stopped');
  await expect(
    target.callApi('draw', undefined, { abortSignal: AbortSignal.abort(reason) }),
  ).rejects.toBe(reason);
  expect(fetch).not.toHaveBeenCalled();
});

it('interrupts the polling delay without waiting for the next poll', async () => {
  vi.useFakeTimers();
  respond(processing);
  const controller = new AbortController();
  const reason = new Error('evaluation stopped');
  const pending = target.callApi('draw', undefined, { abortSignal: controller.signal });
  await vi.advanceTimersByTimeAsync(1);
  controller.abort(reason);
  await expect(Promise.race([pending, vi.advanceTimersByTimeAsync(1)])).rejects.toBe(reason);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(['submission', 'poll', 'download'])('cancels an in-flight %s', async (stage) => {
  vi.useFakeTimers();
  if (stage === 'download') {
    vi.stubEnv('PROMPTFOO_INLINE_MEDIA', 'false');
    respond(done);
  } else if (stage === 'poll') {
    respond(processing);
  }
  const controller = new AbortController();
  const reason = new Error('evaluation stopped');
  const response = createDeferred<Response>();
  fetch.mockReturnValueOnce(response.promise);
  const pending = target.callApi('draw', undefined, { abortSignal: controller.signal });
  await vi.advanceTimersByTimeAsync(3000);
  const count = stage === 'submission' ? 1 : 2;
  expect(fetch).toHaveBeenCalledTimes(count);
  const [input, init] = fetch.mock.calls[count - 1];
  const signal = new Request(input, init).signal;
  expect(signal.aborted).toBe(false);
  controller.abort(reason);
  // A response may arrive even though the caller has cancelled the request.
  const late = stage === 'download' ? new Response('image') : Response.json(done);
  response.resolve(late);
  await expect(pending).rejects.toBe(reason);
  expect(signal.aborted).toBe(true);
  if (stage === 'download') {
    expect(late.bodyUsed).toBe(false);
  }
  expect(fetch).toHaveBeenCalledTimes(count);
});
