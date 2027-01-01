import { BedrockAgentRuntimeClient, RerankCommand } from '@aws-sdk/client-bedrock-agent-runtime';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadApiProvider } from '../../../src/providers';
import { mockProcessEnv } from '../../util/utils';

const query = 'What is the capital of France?';
const documents = ['Tokyo', 'Paris'];
const prompt = JSON.stringify({ query, documents });
const first = { index: 1, relevanceScore: 0.99 };
const second = { index: 0, relevanceScore: 0 };
const config = { accessKeyId: 'test', secretAccessKey: 'test', region: 'ca-central-1' };

function provider(model = 'amazon.rerank-v1:0') {
  return loadApiProvider(`bedrock:rerank:${model}`, { options: { config } });
}

describe('Bedrock Rerank', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(['bedrock:rerank', 'bedrock:rerank:invalid/model'])('rejects %s', async (id) => {
    await expect(loadApiProvider(id)).rejects.toThrow('bedrock:rerank:');
  });

  it.each(['amazon.rerank-v1:0', 'cohere.rerank-v3-5:0', 'vendor.new-model-v2:0'])(
    'ranks inline documents with %s',
    async (model) => {
      const p = await provider(model);
      expect(p.id()).toBe(`bedrock:rerank:${model}`);
      const send = vi.spyOn(BedrockAgentRuntimeClient.prototype, 'send').mockResolvedValue({
        results: [{ ...first, document: { type: 'TEXT' } }],
      } as never);
      const abortSignal = new AbortController().signal;
      expect(
        await p.callApi(JSON.stringify({ query, documents, numberOfResults: 1 }), undefined, {
          abortSignal,
        }),
      ).toEqual({
        output: { results: [first] },
      });
      expect(send).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledWith(expect.any(RerankCommand), { abortSignal });
      expect(send.mock.calls[0][0].input).toEqual({
        queries: [{ type: 'TEXT', textQuery: { text: query } }],
        sources: documents.map((text) => ({
          type: 'INLINE',
          inlineDocumentSource: { type: 'TEXT', textDocument: { text } },
        })),
        rerankingConfiguration: {
          type: 'BEDROCK_RERANKING_MODEL',
          bedrockRerankingConfiguration: {
            numberOfResults: 1,
            modelConfiguration: {
              modelArn: `arn:aws:bedrock:ca-central-1::foundation-model/${model}`,
            },
          },
        },
      });
    },
  );

  it.each([
    [first, second],
    [second, first],
  ])('orders results across pages (%j first)', async (page1, page2) => {
    const p = await provider();
    const send = vi
      .spyOn(BedrockAgentRuntimeClient.prototype, 'send')
      .mockResolvedValueOnce({ results: [page1], nextToken: 'page2' } as never)
      .mockResolvedValueOnce({ results: [page2] } as never);
    expect(await p.callApi(prompt)).toEqual({ output: { results: [first, second] } });
    expect(send.mock.calls[1][0].input).toMatchObject({ nextToken: 'page2' });
  });

  it('rejects repeated pagination tokens before another request', async () => {
    const p = await provider();
    const send = vi
      .spyOn(BedrockAgentRuntimeClient.prototype, 'send')
      .mockResolvedValueOnce({ results: [first], nextToken: 'page2' } as never)
      .mockResolvedValueOnce({ results: [second], nextToken: 'page2' } as never);
    const result = await p.callApi(JSON.stringify({ query, documents: [...documents, 'Madrid'] }));
    expect(result.error).toContain('repeated pagination token');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('does not make requests after cancellation', async () => {
    const p = await provider();
    const send = vi.spyOn(BedrockAgentRuntimeClient.prototype, 'send');
    const abortSignal = AbortSignal.abort(new Error('cancelled'));
    await expect(p.callApi(prompt, undefined, { abortSignal })).rejects.toThrow('cancelled');
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    'malformed',
    '{}',
    JSON.stringify({ query, documents: [] }),
    JSON.stringify({ query: ' ', documents }),
    JSON.stringify({ query, documents: ['\n'] }),
    JSON.stringify({ query, documents, numberOfResults: 3 }),
  ])('rejects invalid input locally: %s', async (invalid) => {
    const p = await provider();
    const send = vi.spyOn(BedrockAgentRuntimeClient.prototype, 'send');
    expect((await p.callApi(invalid)).error).toBeTruthy();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    { results: [] },
    { results: [first] },
    { results: [first, first] },
    { results: [{ index: 2, relevanceScore: 0 }, first] },
    { results: [first, { index: 0, relevanceScore: NaN }] },
    { results: [first, second], nextToken: 'excess' },
  ])('rejects incomplete or invalid rankings', async (response) => {
    const p = await provider();
    vi.spyOn(BedrockAgentRuntimeClient.prototype, 'send').mockResolvedValue(response as never);
    expect((await p.callApi(prompt)).error).toContain('Bedrock Rerank');
  });

  it('does not fall back to unguarded requests or ambient IAM credentials', async () => {
    const send = vi.spyOn(BedrockAgentRuntimeClient.prototype, 'send');
    for (const config of [
      { guardrailIdentifier: 'guard' },
      { guardrailVersion: '1' },
      { apiKey: 'private' },
      { accessKeyId: '', secretAccessKey: '' },
      { accessKeyId: 'incomplete' },
      { sessionToken: 'orphan' },
    ]) {
      const p = await loadApiProvider('bedrock:rerank:amazon.rerank-v1:0', { options: { config } });
      expect((await p.callApi(prompt)).error).toContain('Bedrock Rerank');
    }
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['provider', 'shell'])(
    'rejects partial %s credentials before account fallback',
    async (source) => {
      const partial = { AWS_ACCESS_KEY_ID: 'partial' };
      const restore = mockProcessEnv(source === 'shell' ? partial : {}, {
        clearPrefixes: ['AWS_'],
      });
      try {
        const send = vi
          .spyOn(BedrockAgentRuntimeClient.prototype, 'send')
          .mockRejectedValue(new Error());
        const p = await loadApiProvider('bedrock:rerank:amazon.rerank-v1:0', {
          options: { env: source === 'provider' ? partial : undefined },
        });
        expect((await p.callApi(prompt)).error).toContain('incomplete');
        expect(send).not.toHaveBeenCalled();
      } finally {
        restore();
      }
    },
  );

  it('reports AWS errors and releases the client', async () => {
    const p = await provider();
    vi.spyOn(BedrockAgentRuntimeClient.prototype, 'send').mockRejectedValue(
      new Error('Access denied'),
    );
    const destroy = vi.spyOn(BedrockAgentRuntimeClient.prototype, 'destroy');
    expect((await p.callApi(prompt)).error).toContain('Access denied');
    expect(destroy).toHaveBeenCalledOnce();
  });
});
