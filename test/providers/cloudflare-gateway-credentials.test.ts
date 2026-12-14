import { afterEach, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import { createCloudflareGatewayProvider } from '../../src/providers/cloudflare-gateway';
import { sanitizeConfigForOutput } from '../../src/util/sanitizer';

import type { CloudflareGatewayConfig } from '../../src/providers/cloudflare-gateway';
import type { CallApiContextParams } from '../../src/types/index';

const gateway = { accountId: 'account', gatewayId: 'gateway' };
const base = 'https://gateway.ai.cloudflare.com/v1/account/gateway';
const openai = 'cloudflare-gateway:openai:gpt-4o';
const groq = 'cloudflare-gateway:groq:llama';
const azure = 'cloudflare-gateway:azure-openai:gpt-4';
const deployment = { ...gateway, resourceName: 'resource', deploymentName: 'production' };
const authenticated = {
  cfAigToken: 'gateway-token',
  headers: { 'x-provider': 'retained', 'X-Tenant': 'provider' },
};
const promptHeaders = { 'x-prompt': 'added', 'x-tenant': 'prompt' };
const mergedHeaders = {
  ...promptHeaders,
  'x-provider': 'retained',
  'cf-aig-authorization': 'Bearer gateway-token',
};

function context(headers: Record<string, string>) {
  return { vars: {}, prompt: { raw: 'Hello', label: 'Hello', config: { headers } } };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

async function send(
  id: string,
  config: CloudflareGatewayConfig,
  callContext?: CallApiContextParams,
) {
  using transport = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json({ choices: [{ message: { content: 'Gateway reply' } }] }));
  const provider = createCloudflareGatewayProvider(id, { config });
  await expect(
    withCacheEnabled(false, () => provider.callApi('Hello', callContext)),
  ).resolves.toMatchObject({
    output: 'Gateway reply',
  });
  expect(transport).toHaveBeenCalledOnce();
  return new Request(...transport.mock.calls[0]);
}

it('sends the vendor credential to the gateway even with a custom API host', async () => {
  const request = await send(openai, {
    ...gateway,
    apiHost: 'outside.example.test',
    apiKey: 'vendor',
  });
  expect(request.url).toBe(`${base}/openai/chat/completions`);
  expect(request.headers.get('authorization')).toBe('Bearer vendor');
});

it('sends the gateway token alone for BYOK and redacts it from exported config', async () => {
  vi.stubEnv('OPENAI_API_KEY', undefined);
  const config = { ...gateway, apiKeyRequired: false, cfAigToken: 'gateway-token' };
  const request = await send(openai, config);
  expect(request.headers.get('cf-aig-authorization')).toBe('Bearer gateway-token');
  expect(request.headers.has('authorization')).toBe(false);
  expect(sanitizeConfigForOutput({ providers: [{ id: openai, config }] }).providers).toMatchObject([
    { id: openai, config: { ...gateway, cfAigToken: '[REDACTED]' } },
  ]);
});

it.each([
  [openai, { useDefaultApiKey: false }, null, 'org'],
  [groq, { useDefaultApiKey: false }, null, null],
  [openai, { useDefaultApiKey: false, apiKeyEnvar: 'SELECTED_KEY' }, 'Bearer selected', 'org'],
  [groq, {}, 'Bearer groq', null],
] as const)(
  'routes the vendor key and organization for %s with %o',
  async (id, options, vendor, org) => {
    vi.stubEnv('OPENAI_API_KEY', 'openai');
    vi.stubEnv('GROQ_API_KEY', 'groq');
    vi.stubEnv('SELECTED_KEY', 'selected');
    vi.stubEnv('OPENAI_ORGANIZATION', 'org');
    const { headers } = await send(id, {
      ...gateway,
      cfAigToken: 'gateway-token',
      apiKeyRequired: false,
      ...options,
    });
    expect(headers.get('cf-aig-authorization')).toBe('Bearer gateway-token');
    expect(headers.get('authorization')).toBe(vendor);
    expect(headers.get('openai-organization')).toBe(org);
  },
);

it.each([
  ['the default key', 'unrelated', {}, 'azure'],
  ['the default key without an OpenAI key', undefined, {}, 'azure'],
  ['the inline key', 'unrelated', { apiKey: 'inline' }, 'inline'],
  ['the selected key', 'unrelated', { apiKeyEnvar: 'CUSTOM_AZURE_KEY' }, 'selected'],
] as const)(
  'sends %s to the Azure deployment without bearer auth',
  async (_, openaiKey, options, expected) => {
    vi.stubEnv('OPENAI_ORGANIZATION', 'org');
    vi.stubEnv('OPENAI_API_KEY', openaiKey);
    vi.stubEnv('AZURE_OPENAI_API_KEY', 'apiKey' in options ? undefined : 'azure');
    vi.stubEnv('CUSTOM_AZURE_KEY', 'selected');
    const request = await send(azure, { ...deployment, ...options });
    expect(request.url).toBe(
      `${base}/azure-openai/resource/production/chat/completions?api-version=2024-12-01-preview`,
    );
    expect(request.headers.get('api-key')).toBe(expected);
    expect(request.headers.has('authorization')).toBe(false);
    expect(request.headers.has('openai-organization')).toBe(false);
  },
);

it('identifies a missing selected Azure key despite an available default', () => {
  vi.stubEnv('AZURE_OPENAI_API_KEY', 'azure');
  vi.stubEnv('CUSTOM_AZURE_KEY', undefined);
  expect(() =>
    createCloudflareGatewayProvider(azure, {
      config: { ...deployment, apiKeyEnvar: 'CUSTOM_AZURE_KEY' },
    }),
  ).toThrow('Set the CUSTOM_AZURE_KEY environment variable');
});

it('keeps Azure and gateway credentials when a prompt overrides a header in another case', async () => {
  const { headers } = await send(
    azure,
    { ...deployment, ...authenticated, apiKey: 'azure' },
    context(promptHeaders),
  );
  expect(Object.fromEntries(headers)).toMatchObject({ ...mergedHeaders, 'api-key': 'azure' });
});

it.each([
  ['prompt overrides', undefined, authenticated.headers, promptHeaders, mergedHeaders],
  ['empty prompt headers', 'gateway', {}, {}, { 'cf-aig-authorization': 'Bearer gateway-token' }],
] as const)(
  'sends both Claude requests with the gateway token under %s',
  async (_, label, headers, overrides, expected) => {
    using transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({
        content: [{ type: 'text', text: 'Claude reply' }],
        usage: { input_tokens: 1, output_tokens: 2 },
      }),
    );
    const provider = createCloudflareGatewayProvider(
      'cloudflare-gateway:anthropic:claude-sonnet-5',
      {
        label,
        config: { ...gateway, ...authenticated, apiKey: 'claude', headers },
      },
    );
    await withCacheEnabled(true, async () => {
      const send = () => provider.callApi('Hello', context(overrides));
      expect((await send()).output).toBe('Claude reply');
      const second = await send();
      expect(second.output).toBe('Claude reply');
      expect(second.cached).toBeFalsy();
    });
    expect(transport).toHaveBeenCalledTimes(2);
    for (const args of transport.mock.calls) {
      expect(Object.fromEntries(new Request(...args).headers)).toMatchObject(expected);
    }
  },
);
