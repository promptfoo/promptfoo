import { setImmediate } from 'node:timers/promises';
import { inspect } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { providerRegistry } from '../../src/providers/providerRegistry';
import {
  pipelineCache,
  TransformersEmbeddingProvider,
  TransformersTextGenerationProvider,
} from '../../src/providers/transformers';
import { createDeferred } from '../util/utils';

const { pipeline } = vi.hoisted(() => ({ pipeline: vi.fn() }));
vi.mock('../../src/providers/transformersAvailability', () => ({
  loadTransformers: async () => ({ pipeline }),
}));

const dispose = vi.fn();
const extractor = Object.assign(vi.fn(), { dispose });
const generator = Object.assign(vi.fn(), { dispose });
const vector = [0.25, -0.5];

beforeEach(() => {
  vi.resetAllMocks();
  extractor.mockResolvedValue({ data: new Float32Array(vector), dims: [1, 2] });
  generator.mockResolvedValue([{ generated_text: 'answer' }]);
  pipeline.mockImplementation(async (task) =>
    task === 'feature-extraction' ? extractor : generator,
  );
});

afterEach(async () => {
  await providerRegistry.shutdownAll();
});

describe('feature extraction', () => {
  it('returns an ordinary vector using mean pooling and normalization', async () => {
    const provider = new TransformersEmbeddingProvider('Xenova/all-MiniLM-L6-v2');
    expect(provider.id()).toBe('transformers:feature-extraction:Xenova/all-MiniLM-L6-v2');
    const result = await provider.callEmbeddingApi('text');
    expect(result.embedding).toStrictEqual([0.25, -0.5]);
    expect(result.error).toBeUndefined();
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(pipeline).toHaveBeenCalledWith(
      'feature-extraction',
      'Xenova/all-MiniLM-L6-v2',
      expect.any(Object),
    );
    expect(extractor).toHaveBeenCalledWith('text', { pooling: 'mean', normalize: true });
  });

  it('applies the configured prefix, pooling and disabled normalization', async () => {
    const provider = new TransformersEmbeddingProvider('model', {
      id: 'custom',
      config: { prefix: 'query: ', pooling: 'cls', normalize: false },
    });
    expect(provider.id()).toBe('custom');
    await provider.callEmbeddingApi('text');
    expect(extractor).toHaveBeenCalledWith('query: text', { pooling: 'cls', normalize: false });
  });

  it('rejects text generation on an embedding model', async () => {
    const result = await new TransformersEmbeddingProvider('model').callApi('text');
    expect(result.error).toContain('Cannot use an embedding provider for text generation');
    expect(pipeline).not.toHaveBeenCalled();
  });
});

describe('text generation', () => {
  it('uses generation defaults and returns the generated text', async () => {
    const provider = new TransformersTextGenerationProvider('Xenova/gpt2');
    expect(provider.id()).toBe('transformers:text-generation:Xenova/gpt2');
    const result = await provider.callApi('Hello');
    expect(result.output).toBe('answer');
    expect(result.error).toBeUndefined();
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(pipeline).toHaveBeenCalledWith('text-generation', 'Xenova/gpt2', expect.any(Object));
    expect(generator).toHaveBeenCalledWith('Hello', {
      max_new_tokens: 256,
      return_full_text: false,
    });
  });

  it('translates configured generation parameters including explicit zero', async () => {
    const provider = new TransformersTextGenerationProvider('model', {
      id: 'custom',
      config: {
        temperature: 0,
        maxNewTokens: 100,
        topK: 40,
        topP: 0.9,
        doSample: true,
        repetitionPenalty: 1.2,
        numBeams: 3,
        noRepeatNgramSize: 2,
        returnFullText: true,
      },
    });
    expect(provider.id()).toBe('custom');
    await provider.callApi('text');
    expect(generator).toHaveBeenCalledWith('text', {
      max_new_tokens: 100,
      return_full_text: true,
      temperature: 0,
      top_k: 40,
      top_p: 0.9,
      do_sample: true,
      repetition_penalty: 1.2,
      num_beams: 3,
      no_repeat_ngram_size: 2,
    });
  });

  it.each(['', ' ', 'Hi there!'])(
    'reads the last chat content %j from the first sequence',
    async (content) => {
      generator.mockResolvedValue([
        {
          generated_text: [
            { role: 'user', content: 'Hello' },
            { role: 'assistant', content: content },
          ],
        },
        { generated_text: 'second sequence' },
      ]);
      const provider = new TransformersTextGenerationProvider('model');
      expect((await provider.callApi('Hello')).output).toBe(content);
    },
  );

  it('reports a missing generated_text', async () => {
    generator.mockResolvedValue([{}]);
    const provider = new TransformersTextGenerationProvider('model');
    expect((await provider.callApi('text')).error).toBe('No output generated');
  });
});

function deferInitialization() {
  const initialized = createDeferred<void>();
  const ready = createDeferred<unknown>();
  pipeline.mockImplementationOnce(() => {
    initialized.resolve();
    return ready.promise;
  });
  return { initialized: initialized.promise, ready };
}

describe.each([
  ['embedding', TransformersEmbeddingProvider, extractor, { embedding: vector }],
  ['generation', TransformersTextGenerationProvider, generator, { output: 'answer' }],
] as const)('%s pipeline lifecycle', (kind, Provider, run, expected) => {
  function create() {
    const provider = new Provider('local/model');
    return {
      cleanup: () => provider.cleanup(),
      call: (input: string, abortSignal?: AbortSignal) =>
        'callEmbeddingApi' in provider
          ? provider.callEmbeddingApi(input, { abortSignal })
          : provider.callApi(input, undefined, { abortSignal }),
    };
  }

  it('identifies the missing model and reports other initialization errors', async () => {
    const provider = create();
    pipeline.mockRejectedValueOnce(new Error('Could not locate file for model'));
    expect((await provider.call('text')).error).toContain('Model not found: local/model');

    pipeline.mockRejectedValueOnce(new Error('bad weights'));
    expect((await provider.call('retry')).error).toContain(
      `Transformers.js ${kind} error: bad weights`,
    );
  });

  it('waits for registry shutdown and lets an aborted waiter leave immediately', async () => {
    const provider = create();
    await provider.call('first');
    const pending = createDeferred<void>();
    dispose.mockReturnValueOnce(pending.promise);
    const shutdown = providerRegistry.shutdownAll();
    const waiting = provider.call('waiting');
    const controller = new AbortController();
    const failed = vi.fn();
    const cancelled = provider.call('cancelled', controller.signal).catch(failed);
    const reason = new Error('timed out');
    try {
      controller.abort(reason);
      await setImmediate();
      expect(dispose).toHaveBeenCalledOnce();
      expect(failed).toHaveBeenCalledWith(reason);
      expect(pipeline).toHaveBeenCalledOnce();
      expect(run).toHaveBeenCalledOnce();
    } finally {
      pending.resolve();
      await Promise.all([waiting, cancelled, shutdown]);
    }
    expect(await waiting).toMatchObject(expected);
    expect(pipeline).toHaveBeenCalledTimes(2);
    expect(run.mock.calls.map(([input]) => input)).toEqual(['first', 'waiting']);
  });

  it('keeps a released pending call cancelled after its owner reuses the shared pipeline', async () => {
    const { initialized, ready } = deferInitialization();
    const first = create();
    const second = create();
    const released = first.call('released');
    const retained = second.call('retained');
    await initialized;
    await first.cleanup();
    const reused = first.call('reused');
    ready.resolve(run);

    expect((await released).error).toContain('released');
    expect(await retained).toMatchObject(expected);
    expect(await reused).toMatchObject(expected);
    expect(pipeline).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledWith('retained', expect.anything());
    expect(run).toHaveBeenCalledWith('reused', expect.anything());
    await first.cleanup();
    expect(dispose).not.toHaveBeenCalled();
    expect(await first.call('already initialized')).toMatchObject(expected);
    await second.cleanup();
    expect(dispose).not.toHaveBeenCalled();
    expect(pipeline).toHaveBeenCalledOnce();
    await first.cleanup();
    expect(dispose).toHaveBeenCalledOnce();
  });
});

describe('pipeline cache', () => {
  it('keeps tasks separate for the same model', async () => {
    const embed = new TransformersEmbeddingProvider('model');
    const generate = new TransformersTextGenerationProvider('model');
    expect((await embed.callEmbeddingApi('text')).embedding).toEqual(vector);
    expect((await generate.callApi('text')).output).toBe('answer');
  });

  it('loads separate pipelines for each changed device or dtype', async () => {
    for (const config of [
      { device: 'cpu', dtype: 'fp32' },
      { device: 'webgpu', dtype: 'fp32' },
      { device: 'cpu', dtype: 'q4' },
    ] as const) {
      const provider = new TransformersEmbeddingProvider('model', { config });
      await provider.callEmbeddingApi('text');
      expect(pipeline).toHaveBeenCalledWith(
        'feature-extraction',
        'model',
        expect.objectContaining(config),
      );
    }
  });

  it('releases only the selected model and can reopen it after repeated cleanup', async () => {
    const first = new TransformersEmbeddingProvider('first');
    const second = new TransformersEmbeddingProvider('second');
    const disposeFirst = vi.fn();
    pipeline.mockResolvedValueOnce(
      Object.assign(async () => ({ data: [1] }), { dispose: disposeFirst }),
    );
    expect((await first.callEmbeddingApi('one')).embedding).toEqual([1]);
    expect((await second.callEmbeddingApi('two')).embedding).toEqual(vector);
    await first.cleanup();
    await first.cleanup();
    expect(disposeFirst).toHaveBeenCalledOnce();
    expect(dispose).not.toHaveBeenCalled();
    expect((await second.callEmbeddingApi('still open')).embedding).toEqual(vector);
    expect(pipeline).toHaveBeenCalledTimes(2);
    expect((await first.callEmbeddingApi('again')).embedding).toEqual(vector);
    expect(pipeline).toHaveBeenCalledTimes(3);
    await first.cleanup();
    await second.cleanup();
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it('releases every pipeline even if a disposal fails', async () => {
    const first = new TransformersEmbeddingProvider('first');
    const second = new TransformersEmbeddingProvider('second');
    await first.callEmbeddingApi('text');
    await second.callEmbeddingApi('text');
    dispose.mockRejectedValueOnce(new Error('dispose failed'));
    await providerRegistry.shutdownAll();
    expect(dispose).toHaveBeenCalledTimes(2);
    await first.callEmbeddingApi('reopen');
    await second.callEmbeddingApi('reopen');
    expect(pipeline).toHaveBeenCalledTimes(4);
  });

  it.each(['provider', 'global'])(
    'finishes %s cleanup before pending initialization and disposes its late result',
    async (mode) => {
      const { initialized, ready } = deferInitialization();
      const provider = new TransformersEmbeddingProvider('fixture');
      const call = provider.callEmbeddingApi('hello');
      await initialized;
      const cleanup = mode === 'global' ? providerRegistry.shutdownAll() : provider.cleanup();
      const cleaned = vi.fn();
      void cleanup.then(cleaned);
      try {
        await setImmediate();
        expect(cleaned).toHaveBeenCalledOnce();
        expect(dispose).not.toHaveBeenCalled();
      } finally {
        ready.resolve(extractor);
        await Promise.all([call, cleanup]);
      }
      expect((await call).error).toContain('released');
      expect(extractor).not.toHaveBeenCalled();
      expect(dispose).toHaveBeenCalledOnce();
      expect((await provider.callEmbeddingApi('again')).embedding).toEqual(vector);
      expect(pipeline).toHaveBeenCalledTimes(2);
      await provider.cleanup();
      expect(dispose).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['succeeds', 'fails'])(
    'keeps a replacement cached when released initialization %s',
    async (outcome) => {
      const { initialized, ready } = deferInitialization();
      const lateExtractor = Object.assign(vi.fn(), { dispose: vi.fn() });
      const provider = new TransformersEmbeddingProvider('fixture');
      const released = provider.callEmbeddingApi('released');
      await initialized;
      await provider.cleanup();
      expect((await provider.callEmbeddingApi('replacement')).embedding).toEqual(vector);

      if (outcome === 'succeeds') {
        ready.resolve(lateExtractor);
        expect((await released).error).toContain('released');
        expect(lateExtractor).not.toHaveBeenCalled();
        expect(lateExtractor.dispose).toHaveBeenCalledOnce();
      } else {
        ready.reject(new Error('initialization failed'));
        expect((await released).error).toContain('initialization failed');
      }

      const borrower = new TransformersEmbeddingProvider('fixture');
      expect((await borrower.callEmbeddingApi('share')).embedding).toEqual(vector);
      expect(pipeline).toHaveBeenCalledTimes(2);
      await provider.cleanup();
      expect(dispose).not.toHaveBeenCalled();
      await borrower.cleanup();
      expect(dispose).toHaveBeenCalledOnce();
    },
  );

  it('releases failed and loaded model data while both providers stay usable', async () => {
    const weights = { marker: 'fixture model weights' };
    pipeline.mockRejectedValueOnce(new Error('bad weights', { cause: weights }));
    pipeline.mockResolvedValueOnce(
      Object.assign(async () => ({ data: [1] }), { weights, dispose }),
    );
    const providers = [
      new TransformersEmbeddingProvider('model'),
      new TransformersEmbeddingProvider('model'),
    ];
    // Inspection also visits the value or rejection reason of each settled promise.
    const modelState = () => inspect({ providers, pipelineCache }, { depth: null });
    const callBoth = () =>
      Promise.all(providers.map((provider) => provider.callEmbeddingApi('text')));
    const failures = await callBoth();
    expect(failures.map((r) => r.error)).toEqual([
      expect.stringContaining('bad weights'),
      expect.stringContaining('bad weights'),
    ]);
    expect(modelState()).not.toContain(weights.marker);
    expect((await callBoth()).map((r) => r.embedding)).toEqual([[1], [1]]);
    expect(modelState()).toContain(weights.marker);
    await providerRegistry.shutdownAll();
    expect(modelState()).not.toContain(weights.marker);
    expect(dispose).toHaveBeenCalledOnce();
    expect((await callBoth()).map((r) => r.embedding)).toEqual([vector, vector]);
    expect(pipeline).toHaveBeenCalledTimes(3);
  });
});

it('keeps different model revisions separate', async () => {
  pipeline.mockImplementation(async (_task, _model, options) =>
    Object.assign(async () => [{ generated_text: options.revision }], { dispose }),
  );
  const first = new TransformersTextGenerationProvider('model', {
    config: { revision: 'first' },
  });
  const second = new TransformersTextGenerationProvider('model', {
    config: { revision: 'second' },
  });
  expect((await first.callApi('Hello')).output).toBe('first');
  expect((await second.callApi('Hello')).output).toBe('second');
});

it.each([
  { cacheDir: '/another/cache' },
  { localFilesOnly: true },
  { sessionOptions: { intraOpNumThreads: 2 } },
])('separates pipeline initialization options %j', async (config) => {
  await new TransformersTextGenerationProvider('model').callApi('Hello');
  await new TransformersTextGenerationProvider('model', { config }).callApi('Hello');
  expect(pipeline).toHaveBeenCalledTimes(2);
});

it('shares repeated external weights but distinguishes different buffers', async () => {
  const first = Uint8Array.of(1).buffer;
  for (const data of [first, first, Uint8Array.of(2).buffer]) {
    await new TransformersTextGenerationProvider('model', {
      config: { sessionOptions: { externalData: [{ path: 'weights.bin', data }] } },
    }).callApi('Hello');
  }
  expect(pipeline).toHaveBeenCalledTimes(2);
});

it('shares equal session options regardless of key order or generation settings', async () => {
  const model = 'fixture/text-generation';
  await new TransformersTextGenerationProvider(model, {
    config: {
      sessionOptions: { intraOpNumThreads: 2, interOpNumThreads: 1 },
      maxNewTokens: 10,
    },
  }).callApi('Hello');
  // Equal text in a sliced two-byte string must select the same pipeline.
  await new TransformersTextGenerationProvider(('漢' + model).slice(1), {
    config: {
      sessionOptions: { interOpNumThreads: 1, intraOpNumThreads: 2 },
      maxNewTokens: 20,
    },
  }).callApi('Hello');
  expect(pipeline).toHaveBeenCalledTimes(1);
  expect(generator.mock.calls.map((call) => call[1].max_new_tokens)).toEqual([10, 20]);
});

it('shares an in-flight pipeline across omitted and explicit SDK defaults', async () => {
  const implicit = new TransformersTextGenerationProvider('model');
  const explicit = new TransformersTextGenerationProvider('model', {
    config: { revision: 'main', localFilesOnly: false, sessionOptions: {} },
  });
  const { initialized, ready } = deferInitialization();
  const first = implicit.callApi('first');
  await initialized;
  const second = explicit.callApi('second');
  ready.resolve(generator);
  await Promise.all([first, second]);
  expect(pipeline).toHaveBeenCalledOnce();
  expect(generator).toHaveBeenCalledTimes(2);
});
