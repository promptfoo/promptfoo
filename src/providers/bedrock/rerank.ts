import { z } from 'zod';
import { AwsBedrockGenericProvider } from './base';
import { resolveBedrockMantleRegion } from './mantle';
import type { RerankCommandInput } from '@aws-sdk/client-bedrock-agent-runtime';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../../types/providers';

const text = z.string().max(32_000).regex(/\S/);
const input = z.strictObject({
  query: text,
  documents: z.array(text).min(1).max(1000),
  numberOfResults: z.int().positive().optional(),
});
const ranking = z.object({ index: z.int().nonnegative(), relevanceScore: z.number() });
const page = z.object({
  results: z.array(ranking).min(1),
  nextToken: z.string().min(1).optional(),
});

export class AwsBedrockRerankProvider extends AwsBedrockGenericProvider implements ApiProvider {
  override getRegion(): string {
    return resolveBedrockMantleRegion(this.config, this.env, 'us-west-2');
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const signal = options?.abortSignal;
    signal?.throwIfAborted();
    const { guardrailIdentifier, guardrailVersion } = this.getGuardrailSettings(
      context?.prompt?.config,
    );
    if (guardrailIdentifier || guardrailVersion) {
      return { error: 'Bedrock Rerank does not support guardrails.' };
    }
    let parsed: z.infer<typeof input>;
    try {
      parsed = input.parse(JSON.parse(prompt));
    } catch {
      return {
        error:
          'Bedrock Rerank expects JSON with a query, 1–1000 text documents and an optional positive integer numberOfResults. Each text must be nonblank and at most 32000 characters.',
      };
    }
    const { query, documents, numberOfResults = documents.length } = parsed;
    if (numberOfResults > documents.length) {
      return { error: 'numberOfResults must not exceed the number of documents.' };
    }
    const modelArn = `arn:aws:bedrock:${this.getRegion()}::foundation-model/${this.modelName}`;
    const request: RerankCommandInput = {
      queries: [{ type: 'TEXT', textQuery: { text: query } }],
      sources: documents.map((text) => ({
        type: 'INLINE',
        inlineDocumentSource: { type: 'TEXT', textDocument: { text } },
      })),
      rerankingConfiguration: {
        type: 'BEDROCK_RERANKING_MODEL',
        bedrockRerankingConfiguration: { modelConfiguration: { modelArn }, numberOfResults },
      },
    };
    let client;
    try {
      client = await this.createAgentRuntimeClient('rerank');
      const { paginateRerank } = await import('@aws-sdk/client-bedrock-agent-runtime');
      const results = new Map<number, z.infer<typeof ranking>>();
      const tokens = new Set<string>();
      signal?.throwIfAborted();
      for await (const response of paginateRerank({ client }, request, { abortSignal: signal })) {
        signal?.throwIfAborted();
        const batch = page.safeParse(response);
        if (!batch.success || batch.data.results.length > numberOfResults - results.size) {
          return { error: 'Invalid Bedrock Rerank results.' };
        }
        for (const result of batch.data.results) {
          if (result.index >= documents.length || results.has(result.index)) {
            return { error: 'Bedrock Rerank returned an invalid or duplicate document index.' };
          }
          results.set(result.index, result);
        }
        const { nextToken } = batch.data;
        if (!nextToken) {
          break;
        }
        if (tokens.has(nextToken)) {
          return { error: 'Bedrock Rerank returned a repeated pagination token.' };
        }
        if (results.size === numberOfResults) {
          return { error: 'Bedrock Rerank returned an extra page.' };
        }
        tokens.add(nextToken);
      }
      if (results.size !== numberOfResults) {
        return { error: 'Bedrock Rerank returned an unexpected number of results.' };
      }
      return {
        output: {
          results: [...results.values()].sort((a, b) => b.relevanceScore - a.relevanceScore),
        },
      };
    } catch (err) {
      signal?.throwIfAborted();
      return { error: `Bedrock Rerank failed: ${String(err)}` };
    } finally {
      client?.destroy();
    }
  }
}
