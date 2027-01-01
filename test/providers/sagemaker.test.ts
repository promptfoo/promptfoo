import crypto from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  InvokeEndpointCommand,
  type InvokeEndpointCommandInput,
  SageMakerRuntimeClient,
} from '@aws-sdk/client-sagemaker-runtime';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { clearCache, disableCache, enableCache, getCache, isCacheEnabled } from '../../src/cache';
import cliState from '../../src/cliState';
import logger from '../../src/logger';
import { loadApiProvider, loadApiProviders } from '../../src/providers';
import {
  SageMakerCompletionProvider,
  SageMakerEmbeddingProvider,
} from '../../src/providers/sagemaker';
import telemetry from '../../src/telemetry';
import { createDeferred, createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

type Config = NonNullable<ConstructorParameters<typeof SageMakerCompletionProvider>[1]['config']>;
const send =
  vi.fn<
    (
      input: InvokeEndpointCommandInput,
      client: SageMakerRuntimeClient,
    ) => Promise<{ Body: Uint8Array }>
  >();
const prompt = 'a garden';

function response(data: unknown) {
  return { Body: Buffer.from(JSON.stringify(data)) };
}

function payload(input = send.mock.calls[0][0]) {
  const { Body } = input;
  return JSON.parse(typeof Body === 'string' ? Body : new TextDecoder().decode(Body as Uint8Array));
}

function completion(config: Config = {}) {
  return new SageMakerCompletionProvider('endpoint', {
    config: { modelType: 'custom', ...config },
  });
}

beforeEach(() => {
  vi.spyOn(telemetry, 'record').mockImplementation(() => {});
  onTestFinished(
    mockProcessEnv(
      {
        AWS_ACCESS_KEY_ID: 'process-id',
        AWS_SECRET_ACCESS_KEY: 'process-secret',
        AWS_EC2_METADATA_DISABLED: 'true',
      },
      { clearPrefixes: ['AWS_'] },
    ),
  );
  onTestFinished(isCacheEnabled() ? enableCache : disableCache);
  enableCache();
  send.mockResolvedValue(response({ output: 'answer' }));
  vi.spyOn(SageMakerRuntimeClient.prototype, 'send').mockImplementation(function (
    this: SageMakerRuntimeClient,
    command,
  ) {
    if (!(command instanceof InvokeEndpointCommand)) {
      throw new Error('Expected an inference command');
    }
    return send(command.input, this);
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  send.mockReset();
  await clearCache();
});

it.each(['completion', 'embedding'])(
  'delays %s inference by the configured duration',
  async (mode) => {
    disableCache();
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const started = Date.now();
    let elapsed: number | undefined;
    send.mockImplementation(async () => {
      elapsed = Date.now() - started;
      return response({ output: 'answer', embedding: [1] });
    });
    const pending =
      mode === 'embedding'
        ? new SageMakerEmbeddingProvider('endpoint', { config: { delay: 25 } }).callEmbeddingApi(
            prompt,
          )
        : completion({ delay: 25 }).callApi(prompt);
    await vi.runAllTimersAsync();
    await pending;
    expect(elapsed).toBe(25);
  },
);

describe('SageMaker completion endpoints', () => {
  const messages = [
    { role: 'system', content: 'be concise' },
    { role: 'user', content: prompt },
  ];
  const params = { max_new_tokens: 128, temperature: 0.3, top_p: 0.9 };
  const malformed = '{"role":"user","content":"unterminated';
  const stop = ['END', 'STOP'];
  it.each([
    [
      'openai',
      messages,
      { messages, max_tokens: 128, temperature: 0.3, top_p: 0.9, stop },
      { choices: [{ message: { content: 'reply' } }] },
    ],
    [
      'llama',
      messages,
      { inputs: messages, parameters: { ...params, stop } },
      { generation: 'reply' },
    ],
    [
      'jumpstart',
      prompt,
      { inputs: prompt, parameters: { ...params, do_sample: true } },
      { generated_text: 'reply' },
    ],
    [
      'huggingface',
      prompt,
      { inputs: prompt, parameters: { ...params, do_sample: true, return_full_text: false } },
      [{ generated_text: 'reply' }],
    ],
    ['custom', { conversation: messages }, { conversation: messages }, { response: 'reply' }],
  ] as const)(
    'sends and parses the %s endpoint format selected by ID',
    async (model, input, expected, data) => {
      // The requested format takes precedence over the word "jumpstart" in a deployment name.
      const provider = await loadApiProvider('sagemaker:' + model + ':my-jumpstart-endpoint', {
        options: { config: { maxTokens: 128, temperature: 0.3, topP: 0.9, stopSequences: stop } },
      });
      send.mockResolvedValue(response(data));
      expect(
        await provider.callApi(typeof input === 'string' ? input : JSON.stringify(input)),
      ).toMatchObject({
        output: 'reply',
        metadata: { modelType: model },
        tokenUsage: { numRequests: 1 },
      });
      expect(send.mock.calls[0][0]).toMatchObject({
        EndpointName: 'my-jumpstart-endpoint',
        ContentType: 'application/json',
        Accept: 'application/json',
      });
      expect(payload()).toEqual(expected);
    },
  );

  it.each([
    ['openai', malformed, { prompt: malformed, max_tokens: 128, temperature: 0.3, top_p: 1 }],
    ['llama', prompt, { inputs: prompt, parameters: { ...params, top_p: 1 } }],
    [
      'jumpstart',
      prompt,
      { inputs: prompt, parameters: { ...params, top_p: 1, temperature: 0, do_sample: false } },
    ],
    ['custom', prompt, { prompt }],
  ] as const)('formats text without a stop sequence for %s', async (modelType, input, body) => {
    const provider = completion({
      modelType,
      maxTokens: 128,
      temperature: modelType === 'jumpstart' ? 0 : 0.3,
    });
    send.mockResolvedValue({ Body: Buffer.from('plain response') });
    expect((await provider.callApi(input)).output).toBe('plain response');
    expect(payload()).toEqual(body);
  });

  it('loads a bare endpoint with configured model, ID, credentials and region', async () => {
    vi.stubEnv('AWS_REGION', 'us-west-2');
    const credentials = {
      accessKeyId: 'configured-id',
      secretAccessKey: 'configured-secret',
      sessionToken: 'temporary-token',
    };
    const provider = await loadApiProvider('sagemaker:bare.ts', {
      options: {
        id: 'my-deployment',
        env: { AWS_DEFAULT_REGION: 'us-east-2' },
        config: {
          ...credentials,
          modelType: 'custom',
          region: 'eu-west-1',
          endpoint: 'actual',
          responseFormat: { path: 'json.data.items[1]' },
        },
      },
    });
    send.mockResolvedValue(response({ data: { items: ['decoy', 2] } }));
    expect(provider.id()).toBe('my-deployment');
    expect((await provider.callApi(prompt)).output).toBe(2);
    expect(payload()).toEqual({ prompt });
    const [input, client] = send.mock.calls[0];
    expect(input.EndpointName).toBe('actual');
    expect(await client.config.region()).toBe('eu-west-1');
    expect(await client.config.credentials()).toMatchObject(credentials);
  });

  describe.each([
    ['huggingface', 'json[0].generated_text', true],
    ['huggingface', 'json.generated_text', false],
    ['jumpstart', 'json.generated_text', false],
  ] as const)('%s using %s', (modelType, path, array) => {
    it.each(['', 'reply', undefined, null, false, 0])(
      'extracts generated_text=%j or preserves the record',
      async (generated_text) => {
        const record = { generated_text, metadata: { model_version: '1.0' } };
        const data = array ? [record] : record;
        send.mockResolvedValue(response(data));
        const result = await completion({ modelType }).callApi(prompt);
        expect(result.error).toBeUndefined();
        expect(result.raw).toBe(JSON.stringify(data));
        expect(result.output).toEqual(typeof generated_text === 'string' ? generated_text : record);
        if (generated_text === '') {
          const explicit = completion({ modelType, responseFormat: { path } });
          expect((await explicit.callApi(prompt)).output).toBe('');
        }
      },
    );

    it('keeps a 424 error visible despite an empty generated_text', async () => {
      const error = { generated_text: '', code: 424, message: 'invalid input' };
      send.mockResolvedValue(response(array ? [error] : error));
      expect((await completion({ modelType }).callApi(prompt)).error).toContain(
        '424 invalid input',
      );
    });
  });

  it.each([
    ['openai', 'choice'],
    ['custom', 'output'],
    ['llama', 'generation'],
  ] as const)('prefers a valid %s answer over empty generated_text', async (modelType, value) => {
    send.mockResolvedValue(
      response({
        generated_text: '',
        output: 'output',
        generation: 'generation',
        choices: [{ message: { content: 'choice' } }],
      }),
    );
    expect((await completion({ modelType }).callApi(prompt)).output).toBe(value);
  });

  it('prefers generated_text over a competing OpenAI choice', async () => {
    send.mockResolvedValue(
      response({ generated_text: 'jumpstart', choices: [{ message: { content: 'other' } }] }),
    );
    const provider = await loadApiProvider('sagemaker:openai:deployed');
    expect(provider.id()).toBe('sagemaker:deployed');
    expect((await provider.callApi(JSON.stringify(messages))).output).toBe('jumpstart');
    expect(payload()).not.toHaveProperty('stop');
  });

  it('returns the response object when an extraction path is missing', async () => {
    const data = { text: 'answer', trace: 7 };
    send.mockResolvedValue(response(data));
    expect(
      await completion({ responseFormat: { path: 'json.missing.value' } }).callApi(prompt),
    ).toMatchObject({
      output: data,
      raw: JSON.stringify(data),
    });
  });

  it('rejects an unsupported model ID and a missing model configuration', () => {
    expect(
      () => new SageMakerCompletionProvider('endpoint', { id: 'sagemaker:unsupported:endpoint' }),
    ).toThrow('Invalid model type "unsupported"');
    expect(() => new SageMakerCompletionProvider('endpoint', {})).toThrow('Model type must be set');
  });
});

describe('SageMaker prompt transforms', () => {
  it('accepts a configured function and reports the current input on a shared transformed cache hit', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const provider = completion({ transform: (input) => String(input).trim() });
    expect(warn).not.toHaveBeenCalled();
    send.mockResolvedValue(response({ text: 'answer' }));
    const first = await provider.callApi(' garden');
    expect(payload()).toEqual({ prompt: 'garden' });
    expect(first).toMatchObject({
      output: 'answer',
      metadata: { transformed: true, originalPrompt: ' garden' },
    });
    expect(first.tokenUsage?.total).toBeGreaterThan(0);
    expect(await provider.callApi('garden ')).toMatchObject({
      output: 'answer',
      cached: true,
      tokenUsage: { cached: first.tokenUsage!.total },
      metadata: { transformed: true, originalPrompt: 'garden ' },
    });
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([
    [
      'async (text) => ({content: text, language: context.vars.language})',
      { content: prompt, language: 'fr' },
      true,
    ],
    ['return prompt.toUpperCase()', { prompt: 'A GARDEN' }, true],
    ['() => 42', 42, true],
    ['() => null', { prompt }, false],
    ['() => { throw new Error("bad expression"); }', { prompt }, false],
    [() => undefined, { prompt }, false],
  ] as const)(
    'sends the effective prompt for transform %s',
    async (transform, expected, transformed) => {
      const provider = completion({ transform });
      const result = await provider.callApi(prompt, {
        vars: { language: 'fr' },
        prompt: { raw: prompt, label: 'garden' },
      });
      expect(payload()).toEqual(expected);
      expect(result.metadata?.transformed).toBe(transformed);
    },
  );

  it('loads a real transform file and retains the original input on file transform failure', async () => {
    const dir = createTempDir();
    onTestFinished(() => removeTempDir(dir));
    const file = path.join(dir, 'transform.cjs');
    await writeFile(
      file,
      "module.exports = text => { if (text === 'fail') throw new Error('bad input'); return 'file: ' + text; }",
    );
    const provider = completion({ transform: 'file://' + file });
    expect(await provider.callApi(prompt)).toMatchObject({
      metadata: { transformed: true, originalPrompt: prompt },
    });
    expect(await provider.callApi('fail')).toMatchObject({ metadata: { transformed: false } });
    expect(send.mock.calls.map(([input]) => payload(input))).toEqual([
      { prompt: 'file: a garden' },
      { prompt: 'fail' },
    ]);
  });

  it.each([
    ['custom', 'SageMaker transform error: bad input'],
    ['embedding', 'SageMaker embedding transform error: bad input'],
  ])(
    'reports a rejected %s transform without sending the untransformed input',
    async (type, error) => {
      const [provider] = await loadApiProviders([
        {
          id: 'sagemaker:' + type + ':deployed',
          transform: async () => {
            throw new Error('bad input');
          },
        },
      ]);
      const result =
        type === 'embedding'
          ? await provider.callEmbeddingApi!(prompt)
          : await provider.callApi(prompt);
      expect(result).toEqual({ error });
      expect(send).not.toHaveBeenCalled();
    },
  );
});

describe('SageMaker completion cache', () => {
  // Change one setting in the first lookup, after the request identity has been captured.
  function duringLookup(change: () => void) {
    vi.spyOn(getCache(), 'get').mockImplementationOnce(async () => {
      change();
      return undefined;
    });
  }

  async function expectIsolatedReplays(
    provider: SageMakerCompletionProvider,
    first: unknown,
    second: unknown,
    restore: () => void,
  ) {
    expect((await provider.callApi(prompt)).output).toEqual(first);
    expect((await provider.callApi(prompt)).output).toEqual(second);
    expect(await provider.callApi(prompt)).toMatchObject({ output: second, cached: true });
    restore();
    expect(await provider.callApi(prompt)).toMatchObject({ output: first, cached: true });
    expect(send).toHaveBeenCalledTimes(2);
  }

  it.each([
    ['AWS_SAGEMAKER_MAX_TOKENS', 'max_tokens', 128, 256],
    ['AWS_SAGEMAKER_TEMPERATURE', 'temperature', 0.2, 0.8],
    ['AWS_SAGEMAKER_TOP_P', 'top_p', 0.5, 0.9],
  ] as const)(
    'binds %s to its payload and cache key across lookup',
    async (env, field, first, second) => {
      const provider = completion({ modelType: 'openai' });
      vi.stubEnv(env, String(first));
      duringLookup(() => vi.stubEnv(env, String(second)));
      send.mockImplementation(async (input) =>
        response({ choices: [{ text: payload(input)[field] }] }),
      );
      await expectIsolatedReplays(provider, first, second, () => vi.stubEnv(env, String(first)));
    },
  );

  it.each([
    ['endpoint', 'EndpointName', 'first-endpoint', 'second-endpoint'],
    ['contentType', 'ContentType', 'application/json', 'application/text'],
    ['acceptType', 'Accept', 'application/json', 'application/text'],
  ] as const)(
    'binds %s to its request and cache key across lookup',
    async (field, wire, first, second) => {
      const provider = completion({ [field]: first });
      duringLookup(() => {
        provider.config[field] = second;
      });
      send.mockImplementation(async (input) => response({ output: input[wire] }));
      await expectIsolatedReplays(provider, first, second, () => {
        provider.config[field] = first;
      });
    },
  );

  it.each([
    ['cache lookup', undefined],
    ['cache lookup', { path: 'json.first' }],
    ['endpoint response', { path: undefined }],
    ['endpoint response', { path: 'json.first' }],
  ] as const)('captures the response path before %s (%j)', async (stage, responseFormat) => {
    const provider = completion({ responseFormat: structuredClone(responseFormat) });
    const changePath = () => {
      provider.config.responseFormat ??= {};
      provider.config.responseFormat.path = 'json.second';
    };
    if (stage === 'cache lookup') {
      duringLookup(changePath);
    }
    send.mockImplementation(async () => {
      if (stage === 'endpoint response') {
        changePath();
      }
      return response({ output: 'default', first: 'first', second: 'second' });
    });
    await expectIsolatedReplays(
      provider,
      responseFormat?.path ? 'first' : 'default',
      'second',
      () => {
        provider.config.responseFormat = responseFormat;
      },
    );
  });

  it('keeps an explicit zero for each option despite changing defaults', async () => {
    const provider = completion({ modelType: 'openai', maxTokens: 0, temperature: 0, topP: 0 });
    send.mockResolvedValue(response({ generation: 'answer' }));
    await provider.callApi(prompt);
    vi.stubEnv('AWS_SAGEMAKER_MAX_TOKENS', '256');
    vi.stubEnv('AWS_SAGEMAKER_TEMPERATURE', '0.8');
    vi.stubEnv('AWS_SAGEMAKER_TOP_P', '0.9');
    expect(await provider.callApi(prompt)).toMatchObject({ output: 'answer', cached: true });
    expect(payload()).toMatchObject({ max_tokens: 0, temperature: 0, top_p: 0 });
    expect(send).toHaveBeenCalledOnce();
  });

  it('uses the initial region, then reuses the new regional runtime after a change during lookup', async () => {
    const provider = completion();
    duringLookup(() => vi.stubEnv('AWS_REGION', 'us-west-2'));
    send.mockImplementation(async (_input, client) =>
      response({ output: await client.config.region() }),
    );
    await expectIsolatedReplays(provider, 'us-east-1', 'us-west-2', () =>
      vi.stubEnv('AWS_REGION', undefined),
    );
    vi.stubEnv('AWS_REGION', 'us-west-2');
    expect((await provider.callApi('other')).output).toBe('us-west-2');
    expect(send.mock.calls[2][1]).toBe(send.mock.calls[1][1]);
  });

  it('keeps concurrent requests and their cached outputs in the regions captured before loading credentials', async () => {
    const provider = completion({ region: 'us-east-1' });
    const started = createDeferred<void>();
    const credentials = createDeferred<void>();
    vi.spyOn(provider, 'getCredentials').mockImplementationOnce(async () => {
      started.resolve();
      return credentials.promise;
    });
    send.mockImplementation(async (_input, client) =>
      response({ output: await client.config.region() }),
    );
    const east = provider.callApi(prompt);
    await started.promise;
    provider.config.region = 'us-west-2';
    const west = await provider.callApi(prompt);
    credentials.resolve();
    expect((await east).output).toBe('us-east-1');
    expect(west.output).toBe('us-west-2');
    expect(await provider.callApi(prompt)).toMatchObject({ output: 'us-west-2', cached: true });
    provider.config.region = 'us-east-1';
    expect(await provider.callApi(prompt)).toMatchObject({ output: 'us-east-1', cached: true });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('keeps an injected runtime when the requested region changes', async () => {
    const provider = completion();
    const credentials = vi.spyOn(provider, 'getCredentials');
    const injected = vi.fn().mockResolvedValue(response({ output: 'injected' }));
    provider.sagemakerRuntime = { send: injected };
    expect((await provider.callApi(prompt)).output).toBe('injected');
    provider.config.region = 'us-west-2';
    expect((await provider.callApi(prompt)).output).toBe('injected');
    expect(injected).toHaveBeenCalledTimes(2);
    expect(credentials).not.toHaveBeenCalled();
  });

  it.each(['disabled', 'busted'])('bypasses hashing and replay with the cache %s', async (mode) => {
    const provider = completion();
    send
      .mockResolvedValueOnce(response({ output: 'original' }))
      .mockResolvedValueOnce(response({ output: 'new' }));
    await provider.callApi(prompt);
    if (mode === 'disabled') {
      disableCache();
    }
    const hash = vi.spyOn(crypto, 'createHash');
    const fresh = await provider.callApi(prompt, {
      vars: {},
      prompt: { raw: prompt, label: 'garden' },
      bustCache: mode === 'busted',
    });
    expect(fresh.output).toBe('new');
    expect(hash).not.toHaveBeenCalled();
    enableCache();
    expect(await provider.callApi(prompt)).toMatchObject({ output: 'original', cached: true });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('writes under the original request if caching becomes enabled during inference', async () => {
    disableCache();
    const provider = completion({ modelType: 'openai', endpoint: 'first' });
    vi.stubEnv('AWS_SAGEMAKER_MAX_TOKENS', '128');
    send.mockImplementation(async (input) => {
      enableCache();
      provider.config.endpoint = 'second';
      vi.stubEnv('AWS_SAGEMAKER_MAX_TOKENS', '256');
      return response({ generation: input.EndpointName + '/' + payload(input).max_tokens });
    });
    await expectIsolatedReplays(provider, 'first/128', 'second/256', () => {
      provider.config.endpoint = 'first';
      vi.stubEnv('AWS_SAGEMAKER_MAX_TOKENS', '128');
    });
  });

  it('isolates resolved model types even for identical wire payloads', async () => {
    const custom = new SageMakerCompletionProvider('endpoint', { id: 'sagemaker:custom:endpoint' });
    const openai = new SageMakerCompletionProvider('endpoint', {
      id: 'sagemaker:openai:endpoint',
      config: { modelType: 'custom', maxTokens: 128, temperature: 0.3, topP: 0.9 },
    });
    send.mockResolvedValue(response({ generation: 'custom', choices: [{ text: 'openai' }] }));
    expect((await openai.callApi('question')).output).toBe('openai');
    const prompt = JSON.stringify(payload());
    expect((await custom.callApi(prompt)).output).toBe('custom');
    expect(send.mock.calls[0][0].Body).toEqual(send.mock.calls[1][0].Body);
    expect(await custom.callApi(prompt)).toMatchObject({ output: 'custom', cached: true });
    expect(await openai.callApi('question')).toMatchObject({ output: 'openai', cached: true });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('isolates stop sequences and retries a failed request before replaying either result', async () => {
    const first = completion({ modelType: 'openai', stopSequences: ['END'] });
    const second = completion({ modelType: 'openai', stopSequences: ['STOP'] });
    send.mockImplementation(async (input) =>
      response({ choices: [{ text: payload(input).stop[0] }] }),
    );
    expect((await first.callApi(prompt)).output).toBe('END');
    send.mockRejectedValueOnce(new Error('unavailable'));
    expect(await second.callApi(prompt)).toEqual({ error: 'SageMaker API error: unavailable' });
    expect((await second.callApi(prompt)).output).toBe('STOP');
    expect(await second.callApi(prompt)).toMatchObject({ output: 'STOP', cached: true });
    expect(await first.callApi(prompt)).toMatchObject({ output: 'END', cached: true });
    expect(send).toHaveBeenCalledTimes(3);
  });
});

describe('SageMaker embedding endpoints', () => {
  const vector = [0.1, 0.2];
  it.each([
    ['openai', { input: 'A GARDEN', model: 'embedding' }, { data: [{ embedding: vector }] }],
    ['huggingface', { inputs: 'A GARDEN' }, { embeddings: vector }],
    ['custom', { input: 'A GARDEN', inputs: 'A GARDEN', text: 'A GARDEN' }, { embedding: vector }],
  ] as const)(
    'formats the transformed text for %s and extracts the vector',
    async (modelType, body, data) => {
      const provider = new SageMakerEmbeddingProvider('embed', {
        config: { modelType, transform: 'text => text.toUpperCase()' },
      });
      send.mockResolvedValue(response(data));
      const result = await provider.callEmbeddingApi(prompt);
      expect(payload()).toEqual(body);
      expect(result).toMatchObject({
        embedding: vector,
        metadata: { transformed: true, originalText: prompt },
      });
      expect(result.tokenUsage?.prompt).toBeGreaterThan(0);
    },
  );

  it('loads the embedding route, extracts the configured path and replays its usage', async () => {
    const provider = await loadApiProvider('sagemaker:embedding:deployed', {
      options: { config: { responseFormat: { path: 'json.nested.vector' } } },
    });
    expect(provider.id()).toBe('sagemaker:deployed');
    await expect(provider.callApi(prompt)).rejects.toThrow('Use callEmbeddingApi');
    send.mockResolvedValue(response({ nested: { vector }, embedding: [-1] }));
    const first = await provider.callEmbeddingApi!(prompt);
    expect(first.embedding).toEqual(vector);
    expect(first.tokenUsage?.prompt).toBeGreaterThan(0);
    expect(send.mock.calls[0][0].EndpointName).toBe('deployed');
    expect(await provider.callEmbeddingApi!(prompt)).toMatchObject({
      embedding: vector,
      cached: true,
      tokenUsage: { cached: first.tokenUsage!.prompt },
    });
    expect(send).toHaveBeenCalledOnce();
  });

  it('falls back to the standard vector when the configured path is missing', async () => {
    const provider = await loadApiProvider('sagemaker:embeddings:embed', {
      options: { config: { responseFormat: { path: 'json.missing.vector' } } },
    });
    send.mockResolvedValue(response({ embedding: vector }));
    expect((await provider.callEmbeddingApi!(prompt)).embedding).toEqual(vector);
    expect(send.mock.calls[0][0].EndpointName).toBe('embed');
  });

  it('reports an embedding endpoint failure', async () => {
    send.mockRejectedValue(new Error('unavailable'));
    const provider = new SageMakerEmbeddingProvider('embed', {});
    expect(await provider.callEmbeddingApi(prompt)).toEqual({
      error: 'SageMaker embedding API error: unavailable',
    });
  });
});

it('sends inference to the highest scope with an unmasked region alias', async () => {
  disableCache();
  mockProcessEnv({ AWS_REGION: 'us-gov-east-1' });
  async function invoke(expected: string, env?: Record<string, string>) {
    send.mockClear();
    const provider = new SageMakerCompletionProvider('endpoint', {
      config: { modelType: 'custom' },
      env,
    });
    await provider.callApi(prompt);
    expect(await send.mock.lastCall![1].config.region()).toBe(expected);
  }
  await invoke('us-gov-east-1');
  const mask = { AWS_REGION: '' };
  await invoke('us-east-1', mask);
  await cliState.withEnvFileOverrides({ AWS_DEFAULT_REGION: 'eu-west-1' }, async () => {
    await invoke('eu-west-1');
    await cliState.withEnv({ AWS_REGION: 'eu-central-1' }, async () => {
      await invoke('eu-central-1');
      await invoke('eu-west-1', mask);
      await invoke('us-east-2', { AWS_DEFAULT_REGION: 'us-east-2' });
    });
  });
});

it.each([
  ['4', 4],
  ['', 3],
  ['invalid', 3],
] as const)(
  'applies scoped SageMaker inference settings with retry limit %j',
  async (retries, expected) => {
    const provider = await loadApiProvider('sagemaker:llama:endpoint', {
      env: {
        AWS_REGION: 'us-east-1',
        AWS_SAGEMAKER_MAX_RETRIES: '9',
        AWS_SAGEMAKER_TEMPERATURE: '0.9',
        AWS_SAGEMAKER_TOP_P: '0.8',
        AWS_SAGEMAKER_MAX_TOKENS: '999',
      },
      options: {
        env: {
          AWS_DEFAULT_REGION: 'us-west-2',
          AWS_SAGEMAKER_MAX_RETRIES: retries,
          AWS_SAGEMAKER_TEMPERATURE: '0',
          AWS_SAGEMAKER_TOP_P: 'invalid',
          AWS_SAGEMAKER_MAX_TOKENS: '23',
        },
      },
    });
    await provider.callApi(prompt);
    expect(payload().parameters).toMatchObject({ temperature: 0, top_p: 1, max_new_tokens: 23 });
    const client = send.mock.calls[0][1];
    expect(await client.config.region()).toBe('us-west-2');
    expect(await client.config.maxAttempts()).toBe(expected);
  },
);

describe('SageMaker validation warnings', () => {
  it('reports the invalid option without logging rejected values', () => {
    const warn = vi.spyOn(logger, 'warn');
    const config = {
      accessKeyId: 'private-id',
      secretAccessKey: 'private-secret',
      sessionToken: 'private-token',
      unknownOption: 'private-option',
    };
    new SageMakerCompletionProvider('test-endpoint', {
      config,
      id: 'sagemaker:custom:test-endpoint',
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unknownOption'));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private-');
  });

  it('keeps exceptions from config accessors out of validation warnings', () => {
    const warn = vi.spyOn(logger, 'warn');
    const config = {
      get accessKeyId(): string {
        throw new z.ZodError([{ code: 'custom', path: [], message: 'private-secret' }]);
      },
    };
    new SageMakerCompletionProvider('test-endpoint', {
      config,
      id: 'sagemaker:custom:test-endpoint',
    });
    expect(warn.mock.calls).toEqual([['Error validating SageMaker config']]);
  });
});
