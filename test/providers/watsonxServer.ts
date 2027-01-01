import { once } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { text as readBody } from 'node:stream/consumers';
import type { AddressInfo } from 'node:net';

import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest';
import { clearCache, disableCache, enableCache, isCacheEnabled } from '../../src/cache';
import { WatsonXChatProvider, WatsonXProvider } from '../../src/providers/watsonx';
import { mockProcessEnv } from '../util/utils';
import type { BaseService } from 'ibm-cloud-sdk-core/index.js';

// Route the SDK's IAM token exchange to the same loopback server as generation.
vi.mock('ibm-cloud-sdk-core', async (original) => {
  const sdk = await original<typeof import('ibm-cloud-sdk-core')>();
  return {
    ...sdk,
    IamAuthenticator: class extends sdk.IamAuthenticator {
      constructor(options: ConstructorParameters<typeof sdk.IamAuthenticator>[0]) {
        const local = { ...options, url: serviceUrl };
        super(local);
      }
    },
  };
});

export function tokenFor(id: string, exp = 4102444800) {
  const payload = Buffer.from(JSON.stringify({ exp, iat: 1577836800, sub: id })).toString(
    'base64url',
  );
  return 'eyJhbGciOiJub25lIn0.' + payload + '.signature';
}

const model = 'account/model';

const text = {
  model_id: model,
  model_version: '1',
  created_at: '2025-01-01',
  results: [{ generated_text: 'answer', input_token_count: 50, generated_token_count: 100 }],
};
const chat = {
  choices: [{ message: { content: 'reply' } }],
  usage: { prompt_tokens: 50, completion_tokens: 100, total_tokens: 150 },
};

type Handler = (body: Record<string, unknown>, res: ServerResponse) => unknown;
const api = {
  token: vi.fn<Handler>(({ apikey }) => ({ access_token: tokenFor(String(apikey)) })),
  generation: vi.fn<Handler>(() => text),
  chat: vi.fn<Handler>(() => chat),
  prices: vi.fn<Handler>(() => metadata()),
};
const endpoints: Record<string, Handler> = {
  '/identity/token': api.token,
  '/ml/v1/text/generation': api.generation,
  '/ml/v1/text/chat': api.chat,
  '/ml/v1/foundation_model_specs': api.prices,
};

const variants = [
  { name: 'text', Provider: WatsonXProvider, generate: api.generation, output: 'answer' },
  { name: 'chat', Provider: WatsonXChatProvider, generate: api.chat, output: 'reply' },
] as const;

const requests: {
  method?: string;
  path: string;
  query: Record<string, string>;
  auth?: string;
  body: unknown;
}[] = [];
export let serviceUrl: string;

export function config(overrides: Record<string, unknown>) {
  return {
    serviceUrl,
    version: '2024-03-14',
    modelId: model,
    projectId: 'tenant',
    apiBearerToken: 'private-token',
    ...overrides,
  };
}
export function provider(Provider: typeof WatsonXProvider = WatsonXProvider, overrides = {}) {
  return new Provider('alias', { config: config(overrides) });
}
// Promptfoo's optional dependency declaration exposes only a subset of the installed SDK.
export async function sdk(instance: WatsonXProvider) {
  const client = await instance.getClient();
  return client as typeof client & BaseService;
}
export function metadata(
  input_tier: unknown = 'class_c1',
  output_tier: unknown = 'class_9',
  id = model,
) {
  return {
    resources: [
      { model_id: 'decoy', input_tier: 'class_1', output_tier: 'class_1' },
      { model_id: id, input_tier, output_tier },
    ],
  };
}

export function setupWatsonXServer() {
  let server: Server;
  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const url = new URL(req.url!, serviceUrl);
      const data = await readBody(req);
      const body =
        url.pathname === '/identity/token'
          ? Object.fromEntries(new URLSearchParams(data))
          : data
            ? JSON.parse(data)
            : undefined;
      requests.push({
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        auth: req.headers.authorization,
        body,
      });
      try {
        const handler = endpoints[url.pathname.replace(/^\/second-region/, '')];
        const reply = await handler(body, res);
        if (reply instanceof Error) {
          throw reply;
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(typeof reply === 'string' ? reply : JSON.stringify(reply));
      } catch (error) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errors: [{ message: String(error) }] }));
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    serviceUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  });

  beforeEach(() => {
    const restoreCache = isCacheEnabled() ? enableCache : disableCache;
    const restore = mockProcessEnv({ no_proxy: '127.0.0.1' }, { clearPrefixes: ['WATSONX_'] });
    disableCache();
    return async () => {
      restore();
      await clearCache();
      restoreCache();
    };
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    requests.length = 0;
    for (const handler of Object.values(api)) {
      handler.mockReset();
    }
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { api, chat, model, requests, text, variants };
}
