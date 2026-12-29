import { aroundEach, beforeEach, describe, expect, it } from 'vitest';
import { OpenAiEmbeddingProvider } from '../../../src/providers/openai/embedding';
import { mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { withCompletedCache } from './shared';

const http = mockHttp('OPENAI_');
const sent = () => http.mock.lastCall![0];
const model = 'text-embedding-3-large';
const usage = { total_tokens: 10, prompt_tokens: 10 };
const scoped = {
  OPENAI_API_KEY: 'scoped',
  OPENAI_ORGANIZATION: 'scoped-org',
  LOCAL_MODEL_KEY: 'scoped-selected',
};
const custom = { 'x-openai-originator': 'custom', 'openai-organization': 'tenant' };
function embeddings(
  config: OpenAiEmbeddingProvider['config'] = {},
  env?: OpenAiEmbeddingProvider['env'],
) {
  return new OpenAiEmbeddingProvider(model, { config, env });
}

function reply(embedding: unknown) {
  http.mockResolvedValueOnce(Response.json({ data: [{ embedding }], usage }));
}

aroundEach(withCompletedCache);
beforeEach(() =>
  mockProcessEnv({
    OPENAI_API_KEY: 'ambient',
    OPENAI_ORGANIZATION: 'ambient-org',
    LOCAL_MODEL_KEY: 'ambient-selected',
    MISSING_LOCAL_MODEL_KEY: undefined,
  }),
);

describe('OpenAI embeddings', () => {
  it.each([
    ['float', undefined, 'promptfoo', 'scoped-org'],
    ['base64', custom, 'custom', 'tenant'],
  ] as const)(
    'sends the requested dimensions and %s format and accepts numeric output',
    async (encoding_format, headers, originator, organization) => {
      const passthrough = { dimensions: 2, encoding_format };
      const provider = embeddings({ passthrough, headers, useDefaultApiKey: true }, scoped);
      reply([0.5, -1]);
      expect(provider.id()).toBe('openai:' + model);
      const result = await provider.callEmbeddingApi('Search text');
      expect(result.embedding).toEqual([0.5, -1]);
      expect(sent().url).toBe('https://api.openai.com/v1/embeddings');
      expect(sent().method).toBe('POST');
      expect(Object.fromEntries(sent().headers)).toMatchObject({
        authorization: 'Bearer scoped',
        'x-openai-originator': originator,
        'openai-organization': organization,
      });
      expect(await sent().json()).toEqual({ model, input: 'Search text', ...passthrough });
    },
  );

  it('keeps cached vectors separate by the selected credential and organization', async () => {
    const named = {
      apiHost: 'host.example',
      headers: { 'x-openai-originator': 'custom' },
      apiKeyEnvar: 'LOCAL_MODEL_KEY',
      useDefaultApiKey: false,
    };
    const leased = embeddings(named, scoped);
    expect(leased.id()).toBe(model);
    for (const [provider, key, organization, vector] of [
      [embeddings({ ...named, apiKey: 'inline' }, scoped), 'inline', null, [1]],
      [leased, 'scoped-selected', null, [2]],
      [embeddings(named), 'ambient-selected', null, [3]],
      [embeddings({ ...named, headers: custom }, scoped), 'scoped-selected', 'tenant', [4]],
      [
        embeddings({ ...named, organization: 'explicit-org' }, scoped),
        'scoped-selected',
        'explicit-org',
        [5],
      ],
    ] as const) {
      reply(vector);
      expect(await provider.callEmbeddingApi('Document')).toMatchObject({
        embedding: vector,
        cached: false,
      });
      expect(sent().url).toBe('https://host.example/v1/embeddings');
      expect(sent().headers.get('authorization')).toBe('Bearer ' + key);
      expect(sent().headers.get('x-openai-originator')).toBe('custom');
      expect(sent().headers.get('openai-organization')).toBe(organization);
    }
    expect(await leased.callEmbeddingApi('Document')).toMatchObject({
      embedding: [2],
      cached: true,
    });
    expect(http).toHaveBeenCalledTimes(5);
  });

  it('decodes the same vector on replay and distinguishes incurred usage from the configured price', async () => {
    const provider = embeddings({ cost: 0.42 / 1e6 });
    reply('AACAPgAAAL8AAIA/');
    const fresh = await provider.callEmbeddingApi('Document');
    const replay = await provider.callEmbeddingApi('Document');
    expect(http).toHaveBeenCalledOnce();
    for (const result of [fresh, replay]) {
      expect(result.embedding).toEqual([0.25, -0.5, 1]);
      expect(result.cost).toBeCloseTo(0.0000042, 12);
    }
    expect(fresh).toMatchObject({
      cached: false,
      tokenUsage: { prompt: 10, total: 10, completion: 0, numRequests: 1 },
      latencyMs: expect.any(Number),
    });
    expect(replay).toMatchObject({
      cached: true,
      tokenUsage: { prompt: 10, total: 10, cached: 10, numRequests: 0, incurredTokenUsage: {} },
      latencyMs: fresh.latencyMs,
    });
  });

  it.each([
    ['AAAAPwAAwL8=', [0.5, -1.5]],
    ['AACAPw', [1]],
    ['AAAAAAAAAIABAAAA//9/fw==', [0, -0, 1.401298464324817e-45, 3.4028234663852886e38]],
  ] as const)('decodes little-endian float32 bytes %s', async (encoded, vector) => {
    reply(encoded);
    expect((await embeddings().callEmbeddingApi('Document')).embedding).toEqual(vector);
  });

  it('does not apply OpenAI pricing to another gateway embedding namespace', async () => {
    const provider = embeddings({
      apiKey: 'test-key',
      apiBaseUrl: 'https://gateway.example/v1',
      passthrough: { model: 'vendor/text-embedding-3-small' },
    });
    reply([0.1, 0.2, 0.3]);
    const result = await provider.callEmbeddingApi('test text');
    expect((await sent().json()).model).toBe('vendor/text-embedding-3-small');
    expect(result.cost).toBeUndefined();
  });

  it('prices input-only usage for unknown embedding models', async () => {
    const inputCost = 0.42 / 1e6;
    const provider = new OpenAiEmbeddingProvider('text-embedding-v4', {
      config: { apiKey: 'test-key', inputCost },
    });
    reply([0.1, 0.2, 0.3]);
    const result = await provider.callEmbeddingApi('test text');
    expect(result.tokenUsage).toMatchObject({ prompt: 10, completion: 0, total: 10 });
    expect(result.cost).toBeCloseTo(10 * inputCost, 12);
  });

  it.each([
    ['invalid characters', 'AACAPw!!'],
    ['partial float', 'AQID'],
    ['embedded padding', 'AA=CAPw=='],
    ['excess padding', 'AACAPw==='],
    ['trailing data', 'AACAPw==AAAA'],
    ['NaN', 'AADAfw=='],
    ['positive infinity', 'AACAfw=='],
    ['negative infinity', 'AACA/w=='],
  ])(
    'rejects %s without disclosing the response and allows a later retry',
    async (_reason, embedding) => {
      const provider = embeddings();
      http.mockResolvedValueOnce(
        Response.json({ data: [{ embedding }], metadata: { authorization: 'Bearer private' } }),
      );
      const result = await provider.callEmbeddingApi('Document');
      expect(result.error).toContain('Invalid base64 embedding');
      expect(result.error).not.toContain('private');
      expect(result.embedding).toBeUndefined();
      reply('AACAPw==');
      expect((await provider.callEmbeddingApi('Document')).embedding).toEqual([1]);
    },
  );

  it.each([undefined, null, ''])('reports a missing vector (%s)', async (value) => {
    reply(value);
    expect((await embeddings().callEmbeddingApi('Document')).error).toContain('No embedding');
  });

  const lookalike = 'https://api.openai.com.example/openai';
  it.each([
    ['openai/text-embedding-3-small', 0.0000002],
    ['vendor/text-embedding-3-small', undefined],
  ] as const)('bills the gateway model %s only in the OpenAI namespace', async (meter, cost) => {
    const provider = embeddings(
      {
        apiBaseUrl: lookalike,
        useDefaultApiKey: false,
        apiKeyRequired: false,
        passthrough: { model: meter },
      },
      { OPENAI_API_HOST: 'other.example' },
    );
    reply([1]);
    const result = await provider.callEmbeddingApi('Search');
    expect(provider.id()).toBe(model);
    expect(result.embedding).toEqual([1]);
    expect(sent().url).toBe(lookalike + '/embeddings');
    expect((await sent().json()).model).toBe(meter);
    expect(sent().headers.has('authorization')).toBe(false);
    expect(sent().headers.has('x-openai-originator')).toBe(false);
    expect(sent().headers.get('openai-organization')).toBeNull();
    expect(result.cost).toBe(cost);
  });

  it('rejects a Codex-only model before dispatch', async () => {
    const provider = embeddings({ passthrough: { model: 'gpt-5.3-codex-spark' } });
    await expect(provider.callEmbeddingApi('Document')).rejects.toThrow('openai:codex-sdk');
    expect(http).not.toHaveBeenCalled();
  });

  it('requires a key and string input before dispatch', async () => {
    const provider = embeddings();
    expect(
      (await provider.callEmbeddingApi({ text: 'Document' } as unknown as string)).error,
    ).toContain('Expected string');
    const selected = embeddings(
      { apiKeyEnvar: 'MISSING_LOCAL_MODEL_KEY', useDefaultApiKey: true },
      scoped,
    );
    expect((await selected.callEmbeddingApi('Document')).error).toContain(
      'MISSING_LOCAL_MODEL_KEY',
    );
    mockProcessEnv({ OPENAI_API_KEY: undefined });
    expect((await provider.callEmbeddingApi('Document')).error).toContain('OPENAI_API_KEY');
    expect(http).not.toHaveBeenCalled();
  });

  it('returns transport failures and rejects erroneous HTTP statuses even with a vector', async () => {
    const provider = embeddings({ maxRetries: 0 });
    http.mockRejectedValueOnce(new Error('Disconnected'));
    expect((await provider.callEmbeddingApi('Document')).error).toContain('Disconnected');
    http.mockResolvedValueOnce(
      Response.json(
        { error: { message: 'Forbidden' }, data: [{ embedding: [1] }] },
        { status: 403 },
      ),
    );
    const result = await provider.callEmbeddingApi('Document');
    expect(result.error).toMatch(/403[\s\S]*Forbidden/);
    expect(result.embedding).toBeUndefined();
  });
});
