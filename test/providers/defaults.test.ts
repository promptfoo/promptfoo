import { tmpdir } from 'node:os';

import { afterEach, aroundEach, beforeEach, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import {
  getDefaultProviders,
  setDefaultCompletionProviders,
  setDefaultEmbeddingProviders,
} from '../../src/providers/defaults';
import { hasGoogleDefaultCredentials } from '../../src/providers/google/util';
import {
  clearCodexDefaultProvidersForTesting,
  hasCodexDefaultCredentials,
} from '../../src/providers/openai/codexDefaults';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { createCompletedResponse, createResponseMessage } from '../factories/literalFixtures';
import { createMockProvider } from '../factories/provider';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withoutCache } from './openai/shared';

import type { EnvOverrides } from '../../src/types/env';
import type {
  ApiEmbeddingProvider,
  ApiModerationProvider,
  ApiProvider,
  DefaultProviders,
} from '../../src/types/index';

vi.mock('../../src/providers/google/util', { spy: true });
vi.mock('../../src/providers/openai/codexDefaults', { spy: true });
const adc = vi.mocked(hasGoogleDefaultCredentials);
const codex = vi.mocked(hasCodexDefaultCredentials);
const tempDir = tmpdir();
const send = mockHttp('');
const request = () => send.mock.lastCall![0];
const roles = [
  'gradingProvider',
  'gradingJsonProvider',
  'suggestionsProvider',
  'synthesizeProvider',
] as const;
const embedding = 'openai:text-embedding-3-large';
const moderation = 'openai:omni-moderation-latest';
const googleModel = 'gemini-3.8-flash';
const google = 'https://generativelanguage.googleapis.com/v1beta/';
const openai = 'https://api.openai.com/v1/';
const azure = {
  AZURE_API_BASE_URL: 'https://azure.example',
  AZURE_OPENAI_API_KEY: 'azure-key',
  AZURE_DEPLOYMENT_NAME: 'tenant-chat',
  AZURE_OPENAI_DEPLOYMENT_NAME: 'tenant-chat',
};
const deployment = 'https://azure.example/openai/deployments/';
const mistral = 'https://api.mistral.ai/v1/';
const xai = 'https://api.x.ai/v1/';
const data = { data: [{ embedding: [3, 4] }], usage: { prompt_tokens: 7, total_tokens: 7 } };
const chatReply = {
  choices: [{ message: { content: '{"answer":"ok"}' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
};
aroundEach(withoutCache);
beforeEach(() => {
  mockProcessEnv({ TMP: tempDir, TMPDIR: tempDir });
  adc.mockResolvedValue(false);
  codex.mockReturnValue(false);
});
afterEach(async () => {
  await setDefaultCompletionProviders(undefined as any);
  await setDefaultEmbeddingProviders(undefined as any);
  clearCodexDefaultProvidersForTesting();
  await providerRegistry.shutdownAll();
  vi.clearAllMocks();
});

function defaults(source: 'process' | 'scoped', env: EnvOverrides) {
  if (source === 'process') {
    mockProcessEnv(env);
    return getDefaultProviders();
  }
  return getDefaultProviders(env);
}
async function responses(provider: ApiProvider) {
  send.mockResolvedValueOnce(Response.json(createCompletedResponse('{"answer":"ok"}')));
  const result = await provider.callApi('Question');
  expect(result.output, result.error).toBe('{"answer":"ok"}');
  return request().json();
}
async function chat(provider: ApiProvider) {
  send.mockResolvedValueOnce(Response.json(chatReply));
  expect((await provider.callApi('Question')).error).toBeUndefined();
  return request().json();
}
async function vector(providers: DefaultProviders, payload: object = data) {
  send.mockResolvedValueOnce(Response.json(payload));
  const result = await (providers.embeddingProvider as ApiEmbeddingProvider).callEmbeddingApi(
    'document',
  );
  expect(result.embedding, result.error).toEqual([3, 4]);
  return request().json();
}

it('keeps the OpenAI fallback with only GitHub Models tokens', async () => {
  mockProcessEnv({ GITHUB_TOKEN: 'process-token' });
  const p = await getDefaultProviders({ GITHUB_TOKEN: 'suite-token' });
  expect(adc).toHaveBeenCalledOnce();
  for (const role of roles) {
    expect(p[role].id()).toBe('openai:gpt-6-sol');
  }
});

it('overrides completion and embedding independently, including the rubric grader', async () => {
  const custom = createMockProvider({ id: 'custom:completion' });
  const embed = createMockProvider({ id: 'custom:embedding' });
  await setDefaultCompletionProviders(custom);
  const selected = await getDefaultProviders();
  expect(selected.embeddingProvider.id()).toBe(embedding);
  await setDefaultEmbeddingProviders(embed);
  const both = await getDefaultProviders();
  expect(both.embeddingProvider).toBe(embed);
  for (const role of [...roles, 'llmRubricProvider'] as const) {
    expect(selected[role]).toBe(custom);
    expect(both[role]).toBe(custom);
  }
  await setDefaultCompletionProviders(undefined as any);
  const only = await getDefaultProviders();
  expect(only.embeddingProvider).toBe(embed);
  for (const role of roles) {
    expect(only[role].id()).toBe('openai:gpt-6-sol');
  }
});

it.each(['process', 'scoped'] as const)(
  'uses %s Azure safety settings for the answer',
  async (source) => {
    const env = {
      AZURE_CONTENT_SAFETY_ENDPOINT: 'https://safety.example',
      AZURE_CONTENT_SAFETY_API_VERSION: '2024-01-01',
      AZURE_API_KEY: 'safety-key',
    };
    const p = await defaults(source, env);
    send.mockResolvedValueOnce(
      Response.json({ categoriesAnalysis: [{ category: 'Hate', severity: 2 }] }),
    );
    const r = await (p.moderationProvider as ApiModerationProvider).callModerationApi(
      'Question',
      'Answer',
    );
    expect(r.flags).toMatchObject([{ code: 'hate' }]);
    expect(request().url).toBe(
      'https://safety.example/contentsafety/text:analyze?api-version=2024-01-01',
    );
    expect(request().headers.get('ocp-apim-subscription-key')).toBe('safety-key');
    expect(await request().json()).toMatchObject({ text: 'Answer' });
    mockProcessEnv({ AZURE_CONTENT_SAFETY_ENDPOINT: env.AZURE_CONTENT_SAFETY_ENDPOINT });
    expect(
      (await getDefaultProviders({ AZURE_CONTENT_SAFETY_ENDPOINT: '' })).moderationProvider.id(),
    ).toBe(moderation);
  },
);

it('selects Codex with live search when other API credentials are missing or masked', async () => {
  const masks = {
    ANTHROPIC_API_KEY: '',
    GOOGLE_API_KEY: '',
    GEMINI_API_KEY: '',
    PALM_API_KEY: '',
    MISTRAL_API_KEY: '',
    XAI_API_KEY: '',
  };
  codex.mockReturnValue(true);
  const absent = await getDefaultProviders();
  for (const key of Object.keys(masks)) {
    mockProcessEnv({ [key]: 'ambient' });
  }
  for (const p of [absent, await getDefaultProviders(masks)]) {
    for (const role of [...roles, 'llmRubricProvider', 'webSearchProvider'] as const) {
      expect(p[role]?.id()).toBe('openai:codex-sdk');
    }
    expect(p.webSearchProvider?.config?.web_search_mode).toBe('live');
    expect(p.embeddingProvider.id()).toBe(embedding);
    expect(p.moderationProvider.id()).toBe(moderation);
  }
});

it.each(['GEMINI_API_KEY', 'MISTRAL_API_KEY', 'Codex'])(
  'prefers OpenAI to %s and applies role-specific JSON and reasoning budgets',
  async (key) => {
    if (key === 'Codex') {
      codex.mockReturnValue(true);
    } else {
      mockProcessEnv({ [key]: 'other-key' });
    }
    mockProcessEnv({ OPENAI_API_KEY: 'openai-key' });
    mockProcessEnv({ OPENAI_MAX_TOKENS: '256' });
    const p = await getDefaultProviders();
    for (const role of roles) {
      mockProcessEnv({ OPENAI_MAX_COMPLETION_TOKENS: undefined });
      const body = await responses(p[role]);
      expect(request().url).toBe(openai + 'responses');
      expect(request().headers.get('authorization')).toBe('Bearer openai-key');
      expect(body.model).toBe('gpt-6-sol');
      expect(body.store).toBe(false);
      expect(body.text?.format).toEqual(
        role === 'gradingJsonProvider' || role === 'synthesizeProvider'
          ? { type: 'json_object' }
          : { type: 'text' },
      );
      expect(body).not.toHaveProperty('temperature');
      expect(body).not.toHaveProperty('max_tokens');
      expect(body).not.toHaveProperty('max_completion_tokens');
      mockProcessEnv({ OPENAI_MAX_COMPLETION_TOKENS: '4000' });
      const capped = await responses(p[role]);
      expect(capped.max_output_tokens).toBe(4000);
      expect(capped).not.toHaveProperty('max_tokens');
    }
    expect(p.embeddingProvider.id()).toBe(embedding);
    expect(p.moderationProvider.id()).toBe(moderation);
  },
);

it('uses the scoped OpenAI key for search, embedding and moderation', async () => {
  mockProcessEnv({ OPENAI_API_KEY: 'ambient' });
  const p = await getDefaultProviders({ OPENAI_API_KEY: 'tenant' });
  send.mockResolvedValueOnce(
    Response.json({
      id: 'response-id',
      status: 'completed',
      output: [createResponseMessage('news')],
    }),
  );
  expect((await p.webSearchProvider!.callApi('News')).output).toBe('news');
  const search = await request().json();
  expect(search).toMatchObject({ model: 'gpt-6-sol', tools: [{ type: 'web_search' }] });
  expect(search).not.toHaveProperty('temperature');
  expect(await vector(p)).toMatchObject({ model: 'text-embedding-3-large' });
  send.mockResolvedValueOnce(Response.json({ results: [{ flagged: false }] }));
  await (p.moderationProvider as ApiModerationProvider).callModerationApi('Question', 'Answer');
  expect(await request().json()).toMatchObject({ model: 'omni-moderation-latest' });
  expect(send.mock.calls.map(([r]) => [r.url, r.headers.get('authorization')])).toEqual(
    ['responses', 'embeddings', 'moderations'].map((route) => [openai + route, 'Bearer tenant']),
  );
});

it.each(['GEMINI_API_KEY', 'MISTRAL_API_KEY'])('prefers Anthropic grading to %s', async (key) => {
  const p = await defaults('process', { ANTHROPIC_API_KEY: 'anthropic-key', [key]: 'other-key' });
  for (const role of [...roles, 'llmRubricProvider', 'webSearchProvider'] as const) {
    expect(p[role]?.id()).toBe('anthropic:claude-sonnet-5');
  }
  expect(p.embeddingProvider.id()).toBe(embedding);
});

it.each([
  ['process', 'GEMINI_API_KEY'],
  ['process', 'GOOGLE_API_KEY'],
  ['process', 'PALM_API_KEY'],
  ['scoped', 'GEMINI_API_KEY'],
] as const)('uses %s %s for AI Studio graders ahead of Vertex and Mistral', async (source, key) => {
  adc.mockResolvedValue(true);
  mockProcessEnv({ MISTRAL_API_KEY: 'other-key' });
  if (source === 'scoped') {
    mockProcessEnv({ GEMINI_API_KEY: 'ambient' });
  }
  const p = await defaults(source, { [key]: 'google-key' });
  const interaction = {
    status: 'completed',
    steps: [{ type: 'model_output', content: [{ type: 'text', text: 'done' }] }],
  };
  const generated = { candidates: [{ content: { role: 'model', parts: [{ text: 'done' }] } }] };
  for (const role of [...roles, 'llmRubricProvider'] as const) {
    const jsonGrader = role === 'gradingJsonProvider';
    send.mockResolvedValueOnce(Response.json(jsonGrader ? generated : interaction));
    expect((await p[role]!.callApi('Question')).output).toBe('done');
    if (jsonGrader) {
      expect(request().url).toBe(`${google}models/${googleModel}:generateContent`);
    } else {
      expect(request().url).toBe(google + 'interactions');
      expect(await request().json()).toMatchObject({ model: googleModel });
    }
    expect(request().headers.get('x-goog-api-key')).toBe('google-key');
  }
  expect(p.embeddingProvider.id()).toBe('vertex:gemini-embedding-001');
});

it.each(['process', 'scoped'] as const)(
  'uses %s Mistral credentials ahead of Codex and a masked Azure principal',
  async (source) => {
    codex.mockReturnValue(true);
    if (source === 'scoped') {
      mockProcessEnv({
        MISTRAL_API_KEY: 'ambient',
        XAI_API_KEY: 'xai-key',
        AZURE_CLIENT_ID: 'client',
        AZURE_TENANT_ID: 'tenant',
        AZURE_CLIENT_SECRET: 'secret',
        AZURE_DEPLOYMENT_NAME: 'chat',
        AZURE_OPENAI_DEPLOYMENT_NAME: 'chat',
      });
    }
    const p = await defaults(source, { MISTRAL_API_KEY: 'mistral-key', AZURE_CLIENT_SECRET: '' });
    expect(p.gradingProvider.id()).toBe('mistral:mistral-large-latest');
    for (const role of roles) {
      const body = await chat(p[role]);
      expect(body.model).toBe('mistral-large-latest');
      expect(body.response_format).toEqual(
        role === 'gradingJsonProvider' ? { type: 'json_object' } : undefined,
      );
      expect(request().url).toBe(mistral + 'chat/completions');
    }
    expect(await vector(p)).toMatchObject({ model: 'mistral-embed' });
    expect(request().url).toBe(mistral + 'embeddings');
    for (const [r] of send.mock.calls) {
      expect(r.headers.get('authorization')).toBe('Bearer mistral-key');
    }
  },
);

it.each(['process', 'scoped'] as const)(
  'uses %s xAI graders before Codex while keeping OpenAI embeddings masked',
  async (source) => {
    codex.mockReturnValue(true);
    mockProcessEnv({ OPENAI_API_KEY: 'ambient', XAI_API_KEY: 'ambient' });
    const p = await defaults(source, { XAI_API_KEY: 'xai-key', OPENAI_API_KEY: '' });
    for (const role of roles) {
      expect((await responses(p[role])).model).toBe('grok-4.3');
      expect(request().url).toBe(xai + 'responses');
      expect(request().headers.get('authorization')).toBe('Bearer xai-key');
    }
    expect(p.webSearchProvider?.id()).toBe('xai:responses:grok-4.3');
    expect(p.webSearchProvider?.config?.store).toBe(false);
    expect(p.embeddingProvider.id()).toBe(embedding);
    expect(
      (await (p.embeddingProvider as ApiEmbeddingProvider).callEmbeddingApi('doc')).error,
    ).toMatch(/API key/i);
    expect(send).toHaveBeenCalledTimes(4);
  },
);

async function azureChat(p: DefaultProviders) {
  await chat(p.gradingProvider);
  expect(request().url.startsWith(deployment + 'tenant-chat/chat/completions?')).toBe(true);
  expect(request().headers.get('api-key')).toBe('azure-key');
}

it.each(['scoped', 'process'] as const)(
  'keeps %s Azure vector and chat deployments separate',
  async (source) => {
    mockProcessEnv({
      AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME: 'ambient-vectors',
      AZURE_OPENAI_API_KEY: 'ambient-key',
      AZURE_API_BASE_URL: azure.AZURE_API_BASE_URL,
    });
    const env = { ...azure, AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME: 'tenant-vectors-v1' };
    const p =
      source === 'process'
        ? await defaults(source, env)
        : await cliState.withEnv(
            {
              AZURE_OPENAI_DEPLOYMENT_NAME: 'suite-chat',
              AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME: 'suite-vectors',
            },
            () => getDefaultProviders(env),
          );
    expect(await vector(p)).toMatchObject({ model: 'tenant-vectors-v1', input: 'document' });
    expect(request().url.startsWith(deployment + 'tenant-vectors-v1/embeddings?')).toBe(true);
    expect(request().headers.get('api-key')).toBe('azure-key');
    await azureChat(p);
    expect(adc).not.toHaveBeenCalled();
  },
);

const ai = { embedding: { values: [3, 4] }, usageMetadata: { promptTokenCount: 7 } };
const googleEmbed = google + 'models/gemini-embedding-001:embedContent';
const voyage = 'https://api.voyageai.com/v1/embeddings';
it.each([
  ['scoped', 'GEMINI_API_KEY', googleEmbed, ai],
  ['scoped', 'GOOGLE_API_KEY', googleEmbed, ai],
  ['scoped', 'PALM_API_KEY', googleEmbed, ai],
  ['scoped', 'MISTRAL_API_KEY', mistral + 'embeddings', data],
  ['process', 'MISTRAL_API_KEY', mistral + 'embeddings', data],
  ['scoped', 'VOYAGE_API_KEY', voyage, data],
] as const)('pairs Azure chat with %s %s embeddings', async (source, key, url, payload) => {
  mockProcessEnv({ [key]: 'ambient' });
  const p = await defaults(source, {
    ...azure,
    GOOGLE_GENAI_USE_VERTEXAI: 'true',
    [key]: 'vector-key',
  });
  await vector(p, payload);
  expect(request().url).toBe(url);
  if (url === googleEmbed) {
    expect(request().headers.get('x-goog-api-key')).toBe('vector-key');
  } else {
    expect(request().headers.get('authorization')).toBe('Bearer vector-key');
  }
  await azureChat(p);
  expect(adc).not.toHaveBeenCalled();
});

it('uses Voyage after masking higher-priority vectors', async () => {
  const masks = {
    AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME: '',
    GEMINI_API_KEY: '',
    GOOGLE_API_KEY: '',
    PALM_API_KEY: '',
    MISTRAL_API_KEY: '',
  };
  for (const key of [...Object.keys(masks), 'VOYAGE_API_KEY']) {
    mockProcessEnv({ [key]: 'ambient' });
  }
  const p = await getDefaultProviders({ ...azure, ...masks, VOYAGE_API_KEY: 'scoped' });
  expect(await vector(p)).toMatchObject({ model: 'voyage-3.5' });
  expect(request().url).toBe(voyage);
  expect(request().headers.get('authorization')).toBe('Bearer scoped');
  expect(adc).not.toHaveBeenCalled();
});

it.each([undefined, ''])(
  'retains OpenAI embeddings for Azure with no usable vector key (Voyage %s)',
  async (key) => {
    if (key === '') {
      mockProcessEnv({ VOYAGE_API_KEY: 'ambient' });
    }
    const fallback = await getDefaultProviders({ ...azure, VOYAGE_API_KEY: key });
    expect(fallback.embeddingProvider.id()).toBe(embedding);
    const response = await (fallback.embeddingProvider as ApiEmbeddingProvider).callEmbeddingApi(
      'document',
    );
    expect(response.error).toMatch(/API key/i);
    expect(response.embedding).toBeUndefined();
    expect(adc).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  },
);

it('pairs Azure chat with Vertex when only ADC is available', async () => {
  adc.mockResolvedValue(true);
  const p = await getDefaultProviders(azure);
  expect(p.embeddingProvider.id()).toBe('vertex:gemini-embedding-001');
  await azureChat(p);
  expect(adc).toHaveBeenCalledOnce();
});

it.each([undefined, 'tenant-vectors'])(
  'prefers the configured vector space to %s and ADC',
  async (name) => {
    const provider = createMockProvider({ id: 'custom:existing-vector-space' });
    await setDefaultEmbeddingProviders(provider);
    const p = await getDefaultProviders({ ...azure, AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME: name });
    expect(p.embeddingProvider).toBe(provider);
    await azureChat(p);
    expect(adc).not.toHaveBeenCalled();
  },
);
