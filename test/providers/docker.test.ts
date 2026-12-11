import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../src/cache';
import logger from '../../src/logger';
import { callEmbeddingProvider } from '../../src/matchers/providers';
import { loadApiProvider } from '../../src/providers';
import { createDockerProvider } from '../../src/providers/docker';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import { mockProcessEnv } from '../util/utils';
import { createMockFetchResponse } from './mockProviderResponses';
import { installTracerSpy } from './openai/tracing';

vi.mock('../../src/cache');
const fetch = vi.mocked(fetchWithCache);
const model = 'hf.co/team/Model:Q4_K_M';
const url = 'http://localhost:12434/engines/v1';
const found = createMockFetchResponse({ data: [{ id: 'other' }, { id: model.toLowerCase() }] });
const absent = createMockFetchResponse({ data: [{ id: 'other' }] });
let restoreEnv: () => void;
beforeEach(() => {
  restoreEnv = mockProcessEnv({ DOCKER_MODEL_RUNNER_BASE_URL: undefined });
});
afterEach(() => {
  restoreEnv();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it.each([
  ['chat', '/chat/completions', { message: { content: 'reply' } }, 'https://runner.example'],
  ['completion', '/completions', { text: 'reply' }, 'https://runner.example/'],
] as const)(
  'probes the configured runner and sends a traced %s request even for an absent model',
  async (type, endpoint, choice, base) => {
    const spans = installTracerSpy();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const expectedBase = 'https://runner.example';
    const route = 'docker:' + type + ':' + model;
    const options = {
      id: 'selected',
      env: { DOCKER_MODEL_RUNNER_BASE_URL: base, DOCKER_MODEL_RUNNER_API_KEY: 'test-key' },
    };
    const target =
      type === 'chat'
        ? createDockerProvider(route, options)
        : await loadApiProvider(route, { options });
    fetch
      .mockResolvedValueOnce(absent)
      .mockResolvedValueOnce(
        createMockFetchResponse({ choices: [choice], usage: { total_tokens: 10 } }),
      );
    expect((await target.callApi('request')).output).toBe('reply');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('docker model pull ' + model));
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      expectedBase + '/engines/v1/models',
      expectedBase + '/engines/v1' + endpoint,
    ]);
    const sent = fetch.mock.calls[1][1]!;
    expect(new Headers(sent.headers).get('authorization')).toBe('Bearer test-key');
    expect(JSON.parse(sent.body as string).model).toBe(model);
    expect(spans).toContainEqual(
      expect.objectContaining({
        attributes: expect.objectContaining({
          'gen_ai.provider.name': 'docker',
          'promptfoo.provider.id': 'selected',
        }),
      }),
    );
  },
);

it('uses the default chat endpoint for an unprefixed model and recognizes mixed-case installed names', async () => {
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const target = await loadApiProvider('docker:' + model);
  fetch
    .mockResolvedValueOnce(found)
    .mockResolvedValueOnce(
      createMockFetchResponse({ choices: [{ message: { content: 'reply' } }] }),
    );
  expect((await target.callApi('request')).output).toBe('reply');
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    url + '/models',
    url + '/chat/completions',
  ]);
  expect(fetch.mock.calls[0].slice(4, 6)).toEqual([true, 0]);
  expect(JSON.parse(fetch.mock.calls[1][1]!.body as string).model).toBe(model);
  expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('docker model pull'));
});

it.each(['embedding', 'embeddings'])(
  'uses the %s alias and reports how to pull a missing model',
  async (type) => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const target = await loadApiProvider('docker:' + type + ':' + model);
    fetch
      .mockResolvedValueOnce(absent)
      .mockResolvedValueOnce(createMockFetchResponse({ data: [{ embedding: [0.1, 0.2] }] }));
    expect((await target.callEmbeddingApi!('request')).embedding).toEqual([0.1, 0.2]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([url + '/models', url + '/embeddings']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('docker model pull ' + model));
  },
);

it('includes the underlying failure and the Docker setup guide if discovery fails', async () => {
  fetch.mockRejectedValue(new Error('connection refused'));
  const target = await loadApiProvider('docker:' + model);
  await expect(target.callApi('prompt')).rejects.toThrow(
    /Docker Model Runner.*docs\.docker\.com.*connection refused/s,
  );
  expect(fetch).toHaveBeenCalledOnce();
});

it.each(['chat', 'completion', 'embedding'])(
  'cancels %s before discovery or during its probe',
  async (type) => {
    const target = await loadApiProvider('docker:' + type + ':' + model);
    const call = (abortSignal: AbortSignal) =>
      type === 'embedding'
        ? withProviderCallExecutionContext({ abortSignal }, () =>
            callEmbeddingProvider(target, 'text'),
          )
        : target.callApi('text', undefined, { abortSignal });
    const reason = new DOMException('cancel', 'AbortError');
    await expect(call(AbortSignal.abort(reason))).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).not.toHaveBeenCalled();
    const controller = new AbortController();
    fetch.mockImplementationOnce(async (_url, options) => {
      expect(options?.signal).toBe(controller.signal);
      controller.abort(reason);
      if (type === 'embedding') {
        throw new Error('request interrupted');
      }
      return found;
    });
    const pending = call(controller.signal);
    if (type === 'embedding') {
      await expect(pending).rejects.toBe(reason);
    } else {
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    }
    expect(fetch).toHaveBeenCalledOnce();
  },
);

it('keeps the proxy path when the runner base has multiple trailing slashes', async () => {
  const target = createDockerProvider('docker:embeddings:' + model, {
    env: { DOCKER_MODEL_RUNNER_BASE_URL: 'https://runner.example/proxy//' },
  });
  fetch
    .mockResolvedValueOnce(found)
    .mockResolvedValueOnce(createMockFetchResponse({ data: [{ embedding: [0.1, 0.2] }] }));
  expect((await callEmbeddingProvider(target, 'request')).embedding).toEqual([0.1, 0.2]);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    'https://runner.example/proxy/engines/v1/models',
    'https://runner.example/proxy/engines/v1/embeddings',
  ]);
});

it.each([undefined, 'runner-key'])(
  'uses only runner credentials on a failed request (%s)',
  async (key) => {
    const restore = mockProcessEnv({
      OPENAI_API_KEY: 'unrelated-key',
      DOCKER_MODEL_RUNNER_API_KEY: key,
    });
    try {
      const target = createDockerProvider('docker:chat:' + model, {
        env: { DOCKER_MODEL_RUNNER_BASE_URL: 'https://runner.example/proxy/' },
      });
      fetch
        .mockResolvedValueOnce(found)
        .mockResolvedValueOnce(
          createMockFetchResponse({ error: { message: 'rejected' } }, { status: 401 }),
        );
      expect((await target.callApi('request')).error).toBeTruthy();
      expect(
        fetch.mock.calls.map(([url, opts]) => [
          url,
          new Headers(opts?.headers).get('authorization'),
        ]),
      ).toEqual([
        ['https://runner.example/proxy/engines/v1/models', null],
        ['https://runner.example/proxy/engines/v1/chat/completions', 'Bearer ' + (key ?? 'dmr')],
      ]);
    } finally {
      restore();
    }
  },
);
