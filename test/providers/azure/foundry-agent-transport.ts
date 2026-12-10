import { DefaultAzureCredential } from '@azure/identity';
import { beforeEach, vi } from 'vitest';
import { AzureFoundryAgentProvider } from '../../../src/providers/azure/foundry-agent';
import { createResponseMessage } from '../../factories/literalFixtures';
import { mockHttp } from '../mockHttp';

import type { AzureAssistantProviderOptions } from '../../../src/providers/azure/types';

export const projectUrl = 'https://foundry.fixture.invalid/api/projects/test-project';
export const agent = {
  object: 'agent',
  name: 'weather-agent',
  id: 'agent_123',
  versions: {
    latest: { version: '1', created_at: 1, definition: { kind: 'prompt', model: 'gpt-4.1' } },
  },
};
export const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };
export function reply(id: string, output: unknown[], overrides: Record<string, unknown> = {}) {
  return {
    object: 'response',
    id,
    model: 'gpt-4.1',
    error: null,
    status: 'completed',
    output,
    usage,
    ...overrides,
  };
}
export function createProvider(
  config: AzureAssistantProviderOptions['config'] = {},
  name = agent.name,
) {
  return new AzureFoundryAgentProvider(name, { config: { projectUrl, ...config } });
}
export function message(text: string) {
  return reply('resp_123', [createResponseMessage(text)]);
}
export function token(value = 'fixture-token') {
  return { token: value, expiresOnTimestamp: Date.now() + 3_600_000 };
}

const lookup = vi.fn<(request: Request) => Promise<Response>>();

// The project REST client sends agent lookup through Azure Core. OpenAI uses fetch.
vi.mock('@azure-rest/core-client', async (importOriginal) => {
  const rest = await importOriginal<typeof import('@azure-rest/core-client')>();
  return {
    ...rest,
    getClient(...[endpoint, credential, options]: Parameters<typeof rest.getClient>) {
      return rest.getClient(endpoint, credential, {
        ...options,
        retryOptions: { maxRetries: 0 },
        httpClient: {
          async sendRequest(request) {
            const result = await lookup(
              new Request(request.url, {
                method: request.method,
                headers: request.headers.toJSON(),
              }),
            );
            return {
              request,
              status: result.status,
              headers: {
                get: (name) => result.headers.get(name) ?? undefined,
                has: (name) => result.headers.has(name),
                set: (name, value) => result.headers.set(name, String(value)),
                delete: (name) => result.headers.delete(name),
                toJSON: () => Object.fromEntries(result.headers),
                [Symbol.iterator]: () => result.headers.entries(),
              },
              bodyAsText: await result.text(),
            };
          },
        },
      });
    },
  };
});

export function mockFoundry() {
  const http = mockHttp('AZURE_');
  const respond = vi.fn<(body: Record<string, any>, request: Request) => Promise<unknown>>();
  const getToken = vi.fn<DefaultAzureCredential['getToken']>();
  beforeEach(async () => {
    await import('../../../src/providers/azure/foundryProjectClient');
    lookup
      .mockReset()
      .mockImplementation(async (request) =>
        Response.json({ ...agent, name: new URL(request.url).pathname.split('/').at(-1) }),
      );
    respond.mockReset().mockResolvedValue(message('ok'));
    getToken.mockReset().mockImplementation(async () => token());
    vi.spyOn(DefaultAzureCredential.prototype, 'getToken').mockImplementation(getToken);
    http.mockImplementation(async (req) => {
      const result = await respond(await req.json(), req);
      return result instanceof Response ? result : Response.json(result);
    });
  });
  function respondWith(...bodies: unknown[]) {
    for (const body of bodies) {
      respond.mockResolvedValueOnce(body);
    }
  }
  return { lookup, respond, respondWith, getToken };
}
