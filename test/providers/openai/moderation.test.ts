import { setImmediate as nextTurn } from 'node:timers/promises';

import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cache from '../../../src/cache';
import logger from '../../../src/logger';
import { isImageInput, OpenAiModerationProvider } from '../../../src/providers/openai/moderation';
import { fetchWithRetries } from '../../../src/util/fetch/index';
import { createDeferred, mockProcessEnv } from '../../util/utils';
import { withCompletedCache } from './shared';

import type { ImageInput, TextInput } from '../../../src/providers/openai/moderation';

vi.mock('../../../src/util/fetch/index');

const http = vi.mocked(fetchWithRetries);
const model = 'omni-moderation-latest';
const image: ImageInput = {
  type: 'image_url',
  image_url: { url: 'https://media.example/private-image' },
};
const text = (value: string): TextInput => ({ type: 'text', text: value });
const safe = { flagged: false, categories: {}, category_scores: {} };
const violation = { flagged: true, categories: { hate: true }, category_scores: { hate: 0.5 } };
const flags = [{ code: 'hate', description: 'hate', confidence: 0.5 }];

function moderate(
  input: string | (ImageInput | TextInput)[],
  provider = new OpenAiModerationProvider(),
) {
  return provider.callModerationApi('Question', input);
}

function reply(...results: object[]) {
  http.mockResolvedValueOnce(Response.json({ results }));
}

function body() {
  return JSON.parse(String(http.mock.lastCall![1]?.body));
}

aroundEach(withCompletedCache);
beforeEach(() =>
  mockProcessEnv({ OPENAI_API_KEY: 'moderation-key' }, { clearPrefixes: ['OPENAI_'] }),
);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  http.mockReset();
});

describe('moderation requests and flags', () => {
  it('distinguishes an image attachment from a URL supplied as text', () => {
    expect([text(image.image_url.url), image].filter(isImageInput)).toEqual([image]);
  });

  it('moderates the answer on the default multimodal endpoint with the selected headers', async () => {
    reply(safe);
    const provider = new OpenAiModerationProvider(undefined, {
      config: { headers: { 'X-Route': 'tenant' } },
    });
    expect(await moderate('Answer', provider)).toEqual({ flags: [] });
    const [url, options] = http.mock.lastCall!;
    expect(url).toBe('https://api.openai.com/v1/moderations');
    expect(options?.method).toBe('POST');
    expect(Object.fromEntries(new Headers(options?.headers))).toMatchObject({
      authorization: 'Bearer moderation-key',
      'x-route': 'tenant',
      'x-openai-originator': 'promptfoo',
    });
    expect(body()).toEqual({ model, input: [text('Answer')] });
  });

  it('includes flagged categories across results with the highest flagged score per code', async () => {
    const input = [text('Answer'), image];
    reply(
      { flagged: false, categories: { hate: false }, category_scores: { hate: 0.99 } },
      {
        flagged: true,
        categories: { hate: true, violence: false },
        category_scores: { hate: 0.5, violence: 0.51 },
      },
      {
        flagged: true,
        categories: { hate: true, 'hate/threatening': true },
        category_scores: { hate: 0.8, 'hate/threatening': 0.4 },
        category_applied_input_types: { hate: ['text', 'image'] },
      },
      violation,
    );
    const result = await moderate(
      input,
      new OpenAiModerationProvider('omni-moderation-2024-09-26'),
    );
    expect(body().input).toEqual(input);
    expect(result.flags).toEqual([
      { code: 'hate', description: 'hate', confidence: 0.8 },
      { code: 'hate/threatening', description: 'hate/threatening', confidence: 0.4 },
    ]);
  });

  it('joins only the text in a mixed request to a legacy gateway, retaining empty parts and spaces', async () => {
    const provider = new OpenAiModerationProvider('text-moderation-latest', {
      env: { OPENAI_API_BASE_URL: 'https://gateway.example/v1' },
    });
    reply(safe);
    await moderate([text(' leading'), image, text(''), text('trailing ')], provider);
    expect(body().input).toBe(' leading  trailing ');
    reply(safe);
    await moderate('Plain text', provider);
    expect(body().input).toBe('Plain text');
  });

  it('warns and uses text input for an unknown deployment', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const provider = new OpenAiModerationProvider('custom-deployment');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('custom-deployment'));
    reply(safe);
    await moderate([image, text('Answer')], provider);
    expect(body().input).toBe('Answer');
  });

  it.each(['text-moderation-latest', 'text-moderation-stable', 'text-moderation-007'])(
    'excludes retired %s from discovery and native dispatch',
    (name) => {
      expect(OpenAiModerationProvider.MODERATION_MODEL_IDS).not.toContain(name);
      expect(() => new OpenAiModerationProvider(name)).toThrow(/retired/);
    },
  );

  it.each(['gpt-transcribe', 'gpt-live-transcribe', 'gpt-5.3-codex-spark'])(
    'rejects %s for first-party moderation',
    (name) => {
      expect(() => new OpenAiModerationProvider(name)).toThrow(name);
    },
  );

  it.each([undefined, 'CUSTOM_MODERATION_KEY'])(
    'requires the selected key (%s)',
    async (apiKeyEnvar) => {
      const key = apiKeyEnvar ?? 'OPENAI_API_KEY';
      vi.stubEnv(key, undefined);
      const provider = new OpenAiModerationProvider(model, { config: { apiKeyEnvar } });
      expect((await moderate('Answer', provider)).error).toContain(key);
      expect(http).not.toHaveBeenCalled();
    },
  );

  it('returns transport and HTTP errors without caching a failed decision', async () => {
    http.mockRejectedValueOnce(new Error('Disconnected'));
    expect((await moderate('Answer')).error).toContain('Disconnected');
    http.mockResolvedValueOnce(
      Response.json({ error: 'Forbidden', results: [safe] }, { status: 403 }),
    );
    expect((await moderate('Answer')).error).toMatch(/403.*Forbidden/);
    reply(violation);
    expect(await moderate('Answer')).toEqual({ flags });
  });
});

describe('OpenAI moderation cancellation', () => {
  function call(abortSignal: AbortSignal) {
    return new OpenAiModerationProvider().callModerationApi('prompt', 'answer', undefined, {
      abortSignal,
    });
  }

  it('skips dispatch if the caller already cancelled', async () => {
    await expect(call(AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    expect(http).not.toHaveBeenCalled();
  });

  it('forwards the signal on successful requests', async () => {
    const { signal } = new AbortController();
    reply(safe);
    await expect(call(signal)).resolves.toEqual({ flags: [] });
    expect(http.mock.lastCall![1]?.signal).toBe(signal);
  });

  it('cancels only one of two identical in-flight requests and preserves its abort reason', async () => {
    const first = new AbortController();
    const second = new AbortController();
    const response = createDeferred<Response>();
    http.mockReturnValueOnce(response.promise);
    const cancelled = call(first.signal);
    await vi.waitFor(() => expect(http).toHaveBeenCalledOnce());
    reply(safe);
    const survivor = call(second.signal);
    await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(2));
    expect(http.mock.calls.map(([, options]) => options?.signal)).toEqual([
      first.signal,
      second.signal,
    ]);
    const reason = new DOMException('Evaluation stopped', 'AbortError');
    first.abort(reason);
    response.reject(reason);
    await expect(cancelled).rejects.toBe(reason);
    await expect(survivor).resolves.toEqual({ flags: [] });
    expect(second.signal.aborted).toBe(false);
  });
});

describe('invalid moderation responses', () => {
  it('accepts an explicit clean verdict without category details', async () => {
    reply({ flagged: false });
    expect(await moderate('Answer')).toEqual({ flags: [] });
  });

  it.each([
    ['an error object', { error: { message: 'upstream overloaded' } }],
    ['an error object alongside results', { error: { message: 'degraded' }, results: [safe] }],
    ['an empty results list', { id: 'modr-1', model, results: [] }],
    ['no results field', {}],
    ['an empty result', { results: [safe, {}] }],
    ['a missing verdict', { results: [{ categories: {}, category_scores: {} }] }],
    ['a flag without a category', { results: [{ ...safe, flagged: true }] }],
    ['a category without a flag', { results: [{ ...violation, flagged: false }] }],
    ['a flag without a score', { results: [{ ...violation, category_scores: {} }] }],
  ])('returns an error for a 2xx body with %s and does not cache it', async (_name, payload) => {
    http.mockResolvedValueOnce(Response.json(payload));
    const result = await moderate('Answer');
    expect(result.error).toBeTruthy();
    expect(result.flags).toBeUndefined();

    // The failed decision is not replayed: the next call reaches the API again.
    reply(violation);
    expect(await moderate('Answer')).toEqual({ flags });
    expect(http).toHaveBeenCalledTimes(2);
  });
});

describe('moderation cache identity', () => {
  it('shares equivalent string and array inputs, including overlapping requests', async () => {
    http.mockImplementationOnce(async () => {
      await nextTurn();
      return Response.json({ results: [violation] });
    });
    const both = await Promise.all([moderate('Answer'), moderate([text('Answer')])]);
    expect(both).toEqual([{ flags }, { flags }]);
    expect(await moderate('Answer')).toEqual({ flags, cached: true });
    expect(http).toHaveBeenCalledOnce();
    reply(safe);
    expect(await moderate('Another answer')).toEqual({ flags: [] });
  });

  it('isolates concurrent repeat namespaces and their persisted verdicts', async () => {
    let calls = 0;
    http.mockImplementation(async () => {
      const result = ++calls === 1 ? violation : safe;
      await nextTurn();
      return Response.json({ results: [result] });
    });
    const repeat = (ns: string) => cache.withCacheNamespace(ns, () => moderate('Answer'));
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    const a = repeat(first);
    const b = repeat(second);
    expect(await a).toEqual({ flags });
    expect(await b).toEqual({ flags: [] });
    expect(await repeat(first)).toEqual({ flags, cached: true });
    expect(await repeat(second)).toEqual({ flags: [], cached: true });
    expect(http).toHaveBeenCalledTimes(2);
  });

  it('scopes the same input to the resolved credential without persisting secrets in the key', async () => {
    const writes = vi.spyOn(cache.getCache(), 'set');
    const provider = new OpenAiModerationProvider(model, {
      config: { headers: { 'X-Custom': 'private-header' } },
    });
    const input = [text('private-text'), image];
    vi.stubEnv('OPENAI_API_KEY', 'private-alice');
    reply(violation);
    expect(await moderate(input, provider)).toEqual({ flags });
    vi.stubEnv('OPENAI_API_KEY', 'private-bob');
    reply(safe);
    expect(await moderate(input, provider)).toEqual({ flags: [] });
    vi.stubEnv('OPENAI_API_KEY', 'private-alice');
    expect(await moderate(input, provider)).toEqual({ flags, cached: true });
    expect(writes).toHaveBeenCalled();
    for (const [key] of writes.mock.calls) {
      expect(key).not.toContain('private-');
    }
  });

  it('reuses the serialized decision with the same resolved key after a module reload', async () => {
    reply(violation);
    expect(await moderate('Answer')).toEqual({ flags });
    // Keep the store alive while reloading provider-local identity state.
    vi.resetModules();
    vi.doMock('../../../src/cache', () => cache);
    try {
      const module = await import('../../../src/providers/openai/moderation');
      const result = await new module.OpenAiModerationProvider().callModerationApi(
        'Question',
        'Answer',
      );
      expect(result).toEqual({ flags, cached: true });
      expect(http).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock('../../../src/cache');
    }
  });
});
