import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import {
  VertexResponsesConfigInputJsonSchema,
  VertexResponsesConfigInputSchema,
  VertexResponsesProviderOptionsInputJsonSchema,
  VertexResponsesProviderOptionsInputSchema,
} from '../../src/contracts';

const id = 'vertex:responses:gpt-6-luna';
const ajv = new Ajv();
const validateProvider = ajv.compile(VertexResponsesProviderOptionsInputJsonSchema);
const validateConfig = ajv.compile(VertexResponsesConfigInputJsonSchema);

describe('portable OpenAI Responses on Google Cloud contracts', () => {
  it.each([
    [{ id: 'vertex:responses', config: { model: 'gpt-6-luna', projectId: 'p' } }, true],
    [{ id: 'vertex:gpt-6-luna' }, true],
    [{ id: 'vertex:gpt-6.3-astra' }, true],
    [{ id: 'vertex:gpt-6.2-sol', config: { model: 'gpt-6.2-sol', projectId: 'p' } }, true],
    [
      {
        id: 'vertex:responses',
        config: { model: 'model:v1', apiBaseUrl: 'https://example.test/v1', region: 'us' },
      },
      true,
    ],
    [{ id, config: { model: 'gpt-6-luna', passthrough: { model: 'gpt-6-luna' } } }, true],
    [{ id: 'vertex:responses', config: {} }, false],
    [{ id: 'vertex:responses', config: { model: ' ' } }, false],
    [{ id: 'vertex:responses:', config: { model: 'a' } }, false],
    [{ id: 'vertex:responses', config: { model: 'a', apiKey: 'key' } }, false],
    [{ id, config: { model: '' } }, false],
  ] as const)('checks route and model shape in both contracts: %j', (provider, valid) => {
    expect(VertexResponsesProviderOptionsInputSchema.safeParse(provider).success).toBe(valid);
    expect(validateProvider(provider)).toBe(valid);
  });

  it.each([
    { id, config: { model: 'other' } },
    { id: 'vertex:gpt-6-luna', config: { passthrough: { model: 'other' } } },
    { id, config: { passthrough: { model: 'other' } } },
    { id: 'vertex:responses', config: { model: 'a', passthrough: { model: 'b' } } },
  ])('checks equality in Zod beyond what draft-07 can express: %j', (provider) => {
    expect(validateProvider(provider)).toBe(true);
    expect(VertexResponsesProviderOptionsInputSchema.safeParse(provider).success).toBe(false);
  });

  it('checks passthrough against a configured model even without a provider ID', () =>
    expect(
      VertexResponsesConfigInputSchema.safeParse({ model: 'a', passthrough: { model: 'b' } })
        .success,
    ).toBe(false));

  it.each([
    {},
    {
      projectId: 'customer-project',
      region: 'global',
      max_output_tokens: 1024,
      reasoning: { effort: 'low' },
      stream: true,
      store: false,
    },
    {
      apiBaseUrl: 'https://example.test/v1',
      region: 'us-central1',
      keyFilename: '/keys/google.json',
      scopes: ['https://www.googleapis.com/auth/cloud-platform'],
    },
    { credentials: 'file://google.json' },
    { googleAuthOptions: { credentials: { type: 'external_account' }, keyFile: 'google.json' } },
  ])('accepts supported input in Zod and JSON Schema: %j', (config) => {
    expect(VertexResponsesConfigInputSchema.safeParse(config).success).toBe(true);
    expect(validateConfig(config)).toBe(true);
    const provider = { id, config, env: { GOOGLE_CLOUD_PROJECT: 'customer-project' } };
    expect(VertexResponsesProviderOptionsInputSchema.safeParse(provider).success).toBe(true);
    expect(validateProvider(provider)).toBe(true);
  });

  it.each([
    { apiKey: 'not-oauth' },
    { apiKeyEnvar: 'OPENAI_API_KEY' },
    { organization: 'org-test' },
    { googleAuthOptions: { apiKey: 'not-oauth' } },
    { region: 'us-central1' },
    { apiBaseUrl: '', region: 'us-central1' },
    { max_output_tokens: '1024' },
    { generationConfig: { maxOutputTokens: 1024 } },
  ])('rejects unsupported input in Zod and JSON Schema: %j', (config) => {
    expect(VertexResponsesConfigInputSchema.safeParse(config).success).toBe(false);
    expect(validateConfig(config)).toBe(false);
    expect(VertexResponsesProviderOptionsInputSchema.safeParse({ id, config }).success).toBe(false);
    expect(validateProvider({ id, config })).toBe(false);
  });

  const wrongRoutes = [
    ['vertex:responses', 'vertex:responses:', 'vertex:responses:a b'],
    ['vertex:gemini-4-argon', 'vertex:gpt-6-luna-preview', 'vertex:gpt-6.3-astra-healthcare'],
    ['vertex:chat:gpt-6-luna', 'google:responses:model', 'openai:responses:model'],
  ].flat();
  it.each(wrongRoutes)('rejects another or incomplete provider route: %s', (otherId) => {
    const actual = VertexResponsesProviderOptionsInputSchema.safeParse({ id: otherId }).success;
    expect(actual).toBe(false);
    expect(validateProvider({ id: otherId })).toBe(false);
  });
});
