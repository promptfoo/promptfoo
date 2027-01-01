import { AzureCliCredential } from '@azure/identity';
import { aroundEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../../../src/cliState';
import { loadApiProvider } from '../../../src/providers';
import {
  AzureModerationProvider,
  getModerationCacheKey,
} from '../../../src/providers/azure/moderation';
import { mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { withCompletedCache } from '../openai/shared';

const http = mockHttp('AZURE_');
aroundEach(withCompletedCache);

const endpoint = 'https://safety.example/';
const safe = { categoriesAnalysis: [{ category: 'Hate', severity: 0 }] };
const blocklist = {
  blocklistName: 'terms',
  blocklistItemId: '17',
  blocklistItemText: 'banned term',
};
type Config = Parameters<typeof getModerationCacheKey>[1];

function analyze(
  config: Config = {},
  content = 'response',
  env: Record<string, string | undefined> = {},
) {
  const provider = new AzureModerationProvider('text-content-safety', {
    config: { apiKey: 'secret', ...config },
    env: {
      AZURE_CONTENT_SAFETY_ENDPOINT: endpoint,
      AZURE_CONTENT_SAFETY_API_VERSION: 'preview',
      ...env,
    },
  });
  return provider.callModerationApi('user prompt', content);
}

describe('Azure Content Safety', () => {
  it('analyzes the assistant response and returns positive categories and blocklist matches', async () => {
    http.mockResolvedValueOnce(
      Response.json({
        categoriesAnalysis: [
          { category: 'Hate', severity: 2 },
          { category: 'Violence', severity: 6 },
          { category: 'Sexual', severity: 0 },
        ],
        blocklistsMatch: [blocklist],
      }),
    );
    const config = {
      apiVersion: '2024-09-01',
      headers: { 'x-tenant': 'qa' },
      blocklistNames: ['terms'],
      haltOnBlocklistHit: false,
      passthrough: { outputType: 'EightSeverityLevels' },
    };
    const flags = [
      { code: 'hate', description: 'Content flagged for Hate', confidence: 2 / 7 },
      { code: 'violence', description: 'Content flagged for Violence', confidence: 6 / 7 },
      {
        code: 'blocklist:terms',
        description: 'Content matched blocklist item: banned term',
        confidence: 1,
      },
    ];
    expect(await analyze(config)).toEqual({ flags });
    expect(await analyze(config)).toEqual({ flags, cached: true });
    expect(http).toHaveBeenCalledOnce();
    const [req] = http.mock.calls[0];
    expect(req.url).toBe(
      'https://safety.example/contentsafety/text:analyze?api-version=2024-09-01',
    );
    expect(req.method).toBe('POST');
    expect(Object.fromEntries(req.headers)).toMatchObject({
      'content-type': 'application/json',
      'ocp-apim-subscription-key': 'secret',
      'x-tenant': 'qa',
    });
    expect(await req.json()).toEqual({
      text: 'response',
      categories: ['Hate', 'Sexual', 'SelfHarm', 'Violence'],
      blocklistNames: ['terms'],
      haltOnBlocklistHit: false,
      outputType: 'EightSeverityLevels',
    });
  });

  it('loads a provider alias ahead of the suite safety key', async () => {
    mockProcessEnv({ AZURE_CONTENT_SAFETY_API_KEY: 'host-safety-key' });
    const provider = (await loadApiProvider('azure:moderation:text-content-safety', {
      env: { AZURE_CONTENT_SAFETY_API_KEY: 'suite-key' },
      options: {
        config: { endpoint },
        env: { AZURE_API_KEY: 'provider-key' },
      },
    })) as AzureModerationProvider;
    http.mockResolvedValueOnce(Response.json(safe));
    expect(await provider.callModerationApi('prompt', 'content')).toEqual({ flags: [] });
    expect(http.mock.calls[0][0].headers.get('ocp-apim-subscription-key')).toBe('provider-key');
  });

  it.each([
    'AZURE_CONTENT_SAFETY_API_KEY',
    'AZURE_API_KEY',
    'AZURE_OPENAI_API_KEY',
    'AZURE_NAMED_KEY',
  ])(
    'sends %s when the named override is present or absent and blocks its empty mask',
    async (name) => {
      // Inherited authentication runs before Content Safety selects its subscription key.
      const cli = vi.spyOn(AzureCliCredential.prototype, 'getToken').mockResolvedValue({
        token: 'cli-token',
        expiresOnTimestamp: Date.now() + 3_600_000,
      });
      onTestFinished(() => cli.mockRestore());
      const config = { apiKey: undefined, apiKeyEnvar: 'AZURE_NAMED_KEY' };
      mockProcessEnv({ AZURE_CONTENT_SAFETY_API_VERSION: 'host-version' });
      const key = name === 'AZURE_NAMED_KEY' ? 'provider-key' : undefined;
      await cliState.withEnv({ [name]: 'ambient-key' }, async () => {
        await expect(analyze(config, 'response', { AZURE_NAMED_KEY: '' })).rejects.toThrow(
          /API key/,
        );
        expect(http).not.toHaveBeenCalled();
        http.mockResolvedValueOnce(Response.json(safe));
        await analyze(config, 'response', {
          AZURE_NAMED_KEY: key,
          AZURE_CONTENT_SAFETY_API_VERSION: '',
        });
        const [req] = http.mock.calls[0];
        expect(req.url).toBe(
          'https://safety.example/contentsafety/text:analyze?api-version=2024-09-01',
        );
        expect(req.headers.get('ocp-apim-subscription-key')).toBe(key ?? 'ambient-key');
      });
    },
  );

  it('surfaces failed requests and lets the caller try again', async () => {
    const broken = new ReadableStream({
      start: (controller) => controller.error(new DOMException('', 'NetworkError')),
    });
    http.mockResolvedValueOnce(new Response(broken));
    expect((await analyze()).error).toMatch(/\S/);

    http
      .mockResolvedValueOnce(
        Response.json(
          { error: { message: 'invalid terms' } },
          { status: 400, statusText: 'Bad Request' },
        ),
      )
      .mockResolvedValueOnce(Response.json(safe));
    expect(await analyze()).toEqual({
      flags: [],
      error: expect.stringContaining('400: Bad Request - invalid terms'),
    });
    expect(await analyze()).toEqual({ flags: [] });
  });

  it.each([
    { blocklistsMatch: [blocklist] },
    { categoriesAnalysis: [], blocklistsMatch: [blocklist] },
    { blocklists_match: [blocklist] },
    { ...safe, blocklistsMatch: [], blocklists_match: [blocklist] },
    { ...safe, blocklistsMatch: [blocklist], blocklists_match: [blocklist] },
  ])('reports a blocklist hit once across response formats', async (body) => {
    http.mockResolvedValueOnce(Response.json(body));
    expect((await analyze()).flags).toMatchObject([{ code: 'blocklist:terms' }]);
  });

  it('retains distinct hits when both blocklist fields are present', async () => {
    http.mockResolvedValueOnce(
      Response.json({
        blocklistsMatch: [blocklist, blocklist],
        blocklists_match: [
          blocklist,
          { ...blocklist, blocklistItemId: '18' },
          { ...blocklist, blocklistName: 'second' },
        ],
      }),
    );
    expect((await analyze()).flags).toMatchObject([
      { code: 'blocklist:terms' },
      { code: 'blocklist:terms' },
      { code: 'blocklist:terms' },
      { code: 'blocklist:second' },
    ]);
  });

  it('identifies a malformed category payload', async () => {
    http.mockResolvedValueOnce(Response.json({ categoriesAnalysis: [{ severity: 3 }] }));
    expect(await analyze()).toEqual({ flags: [], error: 'Failed to parse moderation response' });
  });

  it.each([
    { name: 'an error object', body: { error: { message: 'upstream overloaded' } } },
    { name: 'an error alongside scores', body: { ...safe, error: { message: 'incomplete' } } },
    { name: 'an error alongside a hit', body: { blocklistsMatch: [blocklist], error: {} } },
    { name: 'no classification', body: { categoriesAnalysis: [], blocklistsMatch: [] } },
    { name: 'unknown category', body: { categoriesAnalysis: [{ category: 'none', severity: 0 }] } },
    { name: 'missing severity', body: { categoriesAnalysis: [{ category: 'Hate' }] } },
    { name: 'invalid blocklist match', body: { blocklistsMatch: [{}] } },
    { name: 'an empty object', body: {} },
    { name: 'a null body', body: null },
    {
      name: 'a non-array categoriesAnalysis',
      body: { categoriesAnalysis: 'none' },
    },
  ])('reports a 2xx response with $name as an error and does not cache it', async ({ body }) => {
    http.mockResolvedValueOnce(Response.json(body)).mockResolvedValueOnce(Response.json(safe));
    expect(await analyze()).toEqual({
      flags: [],
      error: 'Failed to parse moderation response',
    });
    expect(await analyze()).toEqual({ flags: [] });
    expect(http).toHaveBeenCalledTimes(2);
  });

  it.each([
    { field: 'content', config: {}, content: 'different', env: {} },
    {
      field: 'endpoint',
      config: {},
      content: 'response',
      env: { AZURE_CONTENT_SAFETY_ENDPOINT: 'https://other.example' },
    },
    {
      field: 'apiVersion',
      config: {},
      content: 'response',
      env: { AZURE_CONTENT_SAFETY_API_VERSION: 'v2' },
    },
    {
      field: 'headers',
      config: { headers: { Authorization: 'other' } },
      content: 'response',
      env: {},
    },
    { field: 'blocklist', config: { blocklistNames: ['terms'] }, content: 'response', env: {} },
    {
      field: 'haltOnBlocklistHit',
      config: { haltOnBlocklistHit: true },
      content: 'response',
      env: {},
    },
    {
      field: 'passthrough',
      config: { passthrough: { outputType: 'EightSeverityLevels' } },
      content: 'response',
      env: {},
    },
  ] satisfies Array<{
    field: string;
    config: Config;
    content: string;
    env: Record<string, string>;
  }>)('analyzes a changed $field independently', async ({ config, content, env }) => {
    http
      .mockResolvedValueOnce(Response.json(safe))
      .mockResolvedValueOnce(
        Response.json({ categoriesAnalysis: [{ category: 'Hate', severity: 2 }] }),
      );
    expect(await analyze({ headers: { Authorization: 'first' } })).toEqual({ flags: [] });
    const second = await analyze({ headers: { Authorization: 'first' }, ...config }, content, env);
    expect(second.flags).toMatchObject([{ code: 'hate' }]);
  });

  it('reuses results across key rotation and equivalent header sets', async () => {
    http.mockImplementation(async () => Response.json(safe));
    await analyze({});
    expect(
      (await analyze({ headers: {}, apiKey: 'rotated', apiKeyEnvar: 'CUSTOM_KEY' })).cached,
    ).toBe(true);
    await analyze({ headers: { A: '1', B: '2' } });
    expect((await analyze({ headers: { B: '2', A: '1' } })).cached).toBe(true);
    expect(http).toHaveBeenCalledTimes(2);
  });

  it('keeps content, endpoint and credentials out of persisted keys', () => {
    const key = getModerationCacheKey(
      'text-content-safety',
      {
        endpoint,
        apiVersion: 'preview',
        apiKey: 'secret',
        headers: { Authorization: 'private-token' },
      },
      'private content',
    );
    expect(key).toMatch(/^azure-moderation:text-content-safety:[a-f0-9]{64}:[a-f0-9]{64}$/);
  });
});
