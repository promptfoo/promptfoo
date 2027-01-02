import { AzureCliCredential } from '@azure/identity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../../src/cliState';
import { AzureRealtimeProvider } from '../../../src/providers/azure/realtime';
import { OpenAiRealtimeProvider } from '../../../src/providers/openai/realtime';
import { providerRegistry } from '../../../src/providers/providerRegistry';
import { mockProcessEnv } from '../../util/utils';
import { acknowledge, connect, Socket, sockets } from '../openai/realtimeSocket';

import type { OpenAiRealtimeOptions } from '../../../src/providers/openai/realtime';
import type { CallApiContextParams } from '../../../src/types/providers';

vi.mock('ws', async () => ({ default: (await import('../openai/realtimeSocket')).Socket }));

const model = 'gpt-realtime-1.5-2026-02-23';
const mini = 'gpt-realtime-mini-2025-10-06';
const host = 'models.openai.azure.com';
const route = '/openai/v1/realtime?model=' + model;
const targets: AzureRealtimeProvider[] = [];
let restoreEnv: () => void;
function provider(
  config: OpenAiRealtimeOptions = {},
  deployment = model,
  env?: Record<string, string>,
) {
  const p = new AzureRealtimeProvider(deployment, {
    config: { apiHost: host, apiKey: 'key', ...config },
    env,
  });
  targets.push(p);
  return p;
}
function context(
  conversationId?: string | number,
  label = 'chat',
  config: OpenAiRealtimeOptions = {},
  id?: string,
): CallApiContextParams {
  return {
    vars: {},
    prompt: { raw: 'hi', label, config, id },
    test: { metadata: { conversationId } },
  };
}
const session = context('one');
const textUsage = { input_tokens: 10, output_tokens: 0 };
function finish(ws: Socket, usage: object) {
  ws.receive('response.output_text.done', { text: 'ok' });
  ws.receive('response.done', { response: { usage } });
}
async function turn(
  p: AzureRealtimeProvider,
  ctx?: CallApiContextParams,
  usage: object = textUsage,
  prompt = 'hello',
) {
  const pending = p.callApi(prompt, ctx);
  const ws = await connect();
  await acknowledge(ws);
  finish(ws, usage);
  const result = await pending;
  expect(result.output).toBe('ok');
  return { ws, result };
}
beforeEach(() => {
  restoreEnv = mockProcessEnv({}, { clear: true });
  sockets.length = 0;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  for (const p of targets.splice(0)) {
    p.cleanup();
  }
  vi.unstubAllEnvs();
  restoreEnv();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Azure realtime handshakes', () => {
  it('uses Azure key authentication at the deployed GA socket and bills audio at Azure rates', async () => {
    const { ws, result } = await turn(provider(), undefined, {
      input_tokens: 1000,
      input_token_details: { audio_tokens: 200 },
      output_tokens: 500,
      output_token_details: { audio_tokens: 100 },
    });
    expect(ws.url).toBe('wss://' + host + route);
    expect(ws.headers.get('api-key')).toBe('key');
    expect(ws.headers.has('authorization')).toBe(false);
    expect(result.cost).toBeCloseTo(0.0224, 12);
  });

  it('keeps the configured gateway and v1 suffix despite an OpenAI host override', async () => {
    vi.stubEnv('OPENAI_API_HOST', 'wrong.example');
    const { ws } = await turn(provider({ apiBaseUrl: 'https://gateway.example/azure/openai/v1/' }));
    expect(ws.url).toBe('wss://gateway.example/azure' + route);
    expect(ws.headers.get('api-key')).toBe('key');
    expect(ws.headers.has('authorization')).toBe(false);
  });

  it.each([{ apiBaseUrl: 'https://prompt.example/openai/v1' }, { apiHost: 'prompt.example' }])(
    'requires a prompt credential before connecting to %j',
    async (config) => {
      vi.stubEnv('OPENAI_API_KEY', 'ambient-key');
      vi.spyOn(OpenAiRealtimeProvider.prototype, 'callApi').mockRejectedValueOnce(
        new Error('Unexpected delegate'),
      );
      await expect(provider().callApi('hello', context('A', 'chat', config))).rejects.toThrow(
        'apiKey or apiKeyEnvar',
      );
      expect(sockets).toHaveLength(0);
    },
  );

  it('sends prompt credentials and instructions through a custom HTTP proxy', async () => {
    const config = {
      apiBaseUrl: 'http://127.0.0.1:15500/proxy',
      apiKey: 'local',
      instructions: 'Be concise',
    };
    const p = provider({
      headers: { 'x-api-key': 'gateway-secret', Cookie: 'session=abc', 'x-tenant-id': 'tenant-a' },
    });
    const { ws } = await turn(p, context('A', 'chat', config));
    expect(ws.url).toBe('ws://127.0.0.1:15500/proxy' + route);
    expect(ws.headers.get('api-key')).toBe('local');
    expect(ws.headers.has('x-api-key')).toBe(false);
    expect(ws.headers.has('cookie')).toBe(false);
    expect(ws.headers.has('x-tenant-id')).toBe(false);
    expect(ws.headers.has('authorization')).toBe(false);
    expect(ws.events('session.update')).toMatchObject([
      { session: { instructions: 'Be concise' } },
    ]);
  });

  it('lets prompt modalities override provider modalities in the session', async () => {
    const { ws } = await turn(
      provider({ modalities: ['audio'] }),
      context('one', 'chat', { modalities: ['text'] }),
    );
    expect(ws.events('session.update')).toMatchObject([
      { session: { output_modalities: ['text'] } },
    ]);
  });

  it('sends the Entra token as a bearer credential', async () => {
    vi.spyOn(AzureCliCredential.prototype, 'getToken').mockResolvedValue({
      token: 'entra',
      expiresOnTimestamp: Date.now() + 3600000,
    });
    const p = provider({ apiKey: undefined });
    await p.ensureInitialized();
    const { ws } = await turn(p);
    expect(ws.headers.get('authorization')).toBe('Bearer entra');
    expect(ws.headers.has('api-key')).toBe(false);
  });

  it('uses a provider-scoped prompt key when base Entra authentication fails', async () => {
    vi.spyOn(AzureCliCredential.prototype, 'getToken').mockRejectedValue(
      new Error('login unavailable'),
    );
    const p = provider({ apiKey: undefined }, model, { AZURE_PROMPT_KEY: 'provider' });
    await expect(p.ensureInitialized()).rejects.toThrow(/authentication failed/i);
    const { ws } = await cliState.withEnv({ AZURE_PROMPT_KEY: 'suite' }, () =>
      turn(p, context('A', 'chat', { apiKeyEnvar: 'AZURE_PROMPT_KEY' })),
    );
    expect(ws.headers.get('api-key')).toBe('provider');
  });

  it('resolves a prompt key alias from the process environment', async () => {
    vi.stubEnv('AZURE_PROMPT_KEY', 'process-key');
    const { ws } = await turn(
      provider(),
      context('A', 'chat', { apiKeyEnvar: 'AZURE_PROMPT_KEY' }),
    );
    expect(ws.headers.get('api-key')).toBe('process-key');
  });

  it('requires an Azure endpoint', async () => {
    await expect(provider({ apiHost: undefined }).callApi('hello')).rejects.toThrow(
      /Azure API host or base URL must be set.*https:\/\/www\.promptfoo\.dev\/docs\/providers\/azure\//s,
    );
    expect(sockets).toHaveLength(0);
  });
});

describe('Azure realtime connections', () => {
  it.each([
    ['conversation', context('one'), context('two')],
    ['typed conversation', context(1), context('1')],
    ['prompt ID', context(1, '', {}, 'A'), context(1, '', {}, 'B')],
    ['prompt label', context(1, 'a'), context(1, 'b')],
  ] as const)(
    'isolates by %s and resumes the first socket for its next turn',
    async (_field, a, b) => {
      const p = provider();
      const { ws: first } = await turn(p, a);
      const { ws: second } = await turn(p, b);
      expect(first).not.toBe(second);
      const pending = p.callApi('follow-up', a);
      await vi.advanceTimersByTimeAsync(0);
      expect(first.events('conversation.item.create')).toHaveLength(2);
      await acknowledge(first, 'follow-up');
      finish(first, textUsage);
      expect((await pending).output).toBe('ok');
      expect(first.events('response.create')).toHaveLength(2);
      expect(second.events('response.create')).toHaveLength(1);
      p.cleanup();
      expect(providerRegistry.has(p)).toBe(false);
      expect(first.readyState).not.toBe(Socket.OPEN);
      expect(second.readyState).not.toBe(Socket.OPEN);
    },
  );

  it('fingerprints the effective conversation setting for a row', () => {
    const p = provider({ maintainContext: false });
    expect(p.getFingerprintConfig({ conversationId: 0 }).maintainContext).toBe(false);
    const promptConfig = { maintainContext: true };
    expect(p.getFingerprintConfig({ conversationId: 0, promptConfig }).maintainContext).toBe(true);
    expect(p.getFingerprintConfig({ conversationId: '', promptConfig }).maintainContext).toBe(
      false,
    );
  });

  it.each([undefined, ''])(
    'closes stateless connections for conversation %j even with maintainContext',
    async (id) => {
      const p = provider({ maintainContext: true });
      const { ws } = await turn(p, context(id));
      expect(ws.readyState).not.toBe(Socket.OPEN);
      expect((await turn(p, context(id))).ws).not.toBe(ws);
    },
  );

  it('closes the connection when the evaluation ends and registers again for the next one', async () => {
    const p = provider();
    for (let run = 0; run < 2; run++) {
      const { ws } = await providerRegistry.withEvaluation(() => turn(p, session));
      expect(ws.readyState).not.toBe(Socket.OPEN);
    }
  });

  it('reconnects when a prompt overrides the base endpoint, key, or headers', async () => {
    const p = provider({ apiBaseUrl: 'https://base.example/openai/v1' });
    const { ws: base } = await turn(p, session);
    const change = (config: OpenAiRealtimeOptions) =>
      turn(p, context('one', 'chat', { apiHost: 'alternate.example', ...config }));
    const { ws: alternate } = await change({ apiKey: 'key' });
    expect(alternate.url).toBe('wss://alternate.example' + route);
    expect(base.readyState).not.toBe(Socket.OPEN);
    const { ws: rotated } = await change({ apiKey: 'rotated' });
    expect(rotated.headers.get('api-key')).toBe('rotated');
    expect(alternate.readyState).not.toBe(Socket.OPEN);
    const { ws: tenant } = await change({ apiKey: 'rotated', headers: { 'x-tenant': 'qa' } });
    expect(tenant.headers.get('x-tenant')).toBe('qa');
    expect(rotated.readyState).not.toBe(Socket.OPEN);
  });

  it('clears prior tool settings on the same connection', async () => {
    const p = provider();
    const tools = [{ type: 'function', name: 'lookup' }];
    const { ws } = await turn(p, context('one', 'chat', { tools, tool_choice: 'required' }));
    expect((await turn(p, session)).ws).toBe(ws);
    expect(ws.events('session.update')).toMatchObject([
      { session: { tools, tool_choice: 'required' } },
      { session: { tools: [], tool_choice: 'auto' } },
    ]);
  });

  it('waits for an active turn before changing its instructions or credentials', async () => {
    const p = provider();
    const submit = (instructions: string, apiKey?: string) =>
      p.callApi(instructions, context('one', 'chat', { instructions, apiKey }));
    const first = submit('first');
    const second = submit('second');
    const ws = await connect();
    expect(ws.events('session.update')[0]).toHaveProperty('session.instructions', 'first');
    await acknowledge(ws);
    const third = submit('third', 'rotated');
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.readyState).toBe(Socket.OPEN);
    finish(ws, textUsage);
    expect((await first).output).toBe('ok');
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.events('session.update')[1]).toHaveProperty('session.instructions', 'second');
    await acknowledge(ws, 'second');
    finish(ws, textUsage);
    expect((await second).output).toBe('ok');
    const next = await connect();
    expect(next.headers.get('api-key')).toBe('rotated');
    await acknowledge(next);
    finish(next, textUsage);
    expect((await third).output).toBe('ok');
  });

  it('releases a stateless delegate when its call rejects', async () => {
    const failure = new Error('realtime request failed');
    vi.spyOn(OpenAiRealtimeProvider.prototype, 'callApi').mockRejectedValueOnce(failure);
    const cleanup = vi.spyOn(OpenAiRealtimeProvider.prototype, 'cleanup');
    const p = provider();
    await expect(p.callApi('hi')).rejects.toBe(failure);
    expect(cleanup).toHaveBeenCalledOnce();
    p.cleanup();
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('releases a stateless delegate on failure and honors the prompt timeout', async () => {
    const cleanup = vi.spyOn(OpenAiRealtimeProvider.prototype, 'cleanup');
    vi.stubEnv('OPENAI_API_KEY', 'ambient-key');
    vi.stubEnv('AZURE_PROMPT_KEY', 'prompt-key');
    const p = provider({ headers: { 'x-custom': 'inherited' } });
    const pending = p.callApi(
      'hi',
      context(undefined, 'chat', {
        websocketTimeout: 47,
        apiHost: 'prompt.example',
        apiKeyEnvar: 'AZURE_PROMPT_KEY',
      }),
    );
    const ws = await connect();
    expect(ws.url).toBe('wss://prompt.example' + route);
    expect(ws.headers.get('api-key')).toBe('prompt-key');
    expect(ws.headers.has('authorization')).toBe(false);
    expect(ws.headers.has('x-custom')).toBe(false);
    await vi.advanceTimersByTimeAsync(47);
    expect(ws.readyState).not.toBe(Socket.OPEN);
    expect((await pending).error).toMatch(/timeout|timed out/i);
    expect(cleanup).toHaveBeenCalled();
    cleanup.mockClear();
    p.cleanup();
    expect(cleanup).not.toHaveBeenCalled();
  });
});

describe('Azure realtime billing', () => {
  it('aggregates cached text, audio, and images across tool and follow-up responses', async () => {
    const p = provider({ functionCallHandler: async () => 'found' }, mini);
    const pending = p.callApi('lookup', session);
    const ws = await connect();
    await acknowledge(ws);
    ws.receive('response.output_item.added', {
      item: { type: 'function_call', call_id: '1', name: 'lookup', arguments: '' },
    });
    ws.receive('response.function_call_arguments.done', { call_id: '1', arguments: '{}' });
    ws.receive('response.done', {
      response: {
        usage: {
          input_tokens: 1030,
          input_token_details: {
            text_tokens: 1000,
            audio_tokens: 20,
            image_tokens: 10,
            cached_tokens: 100,
            cached_tokens_details: { text_tokens: 70, audio_tokens: 20, image_tokens: 10 },
          },
          output_tokens: 30,
          output_token_details: { audio_tokens: 10 },
        },
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.events('response.create')).toHaveLength(2);
    finish(ws, { input_tokens: 100, input_token_details: { image_tokens: 100 }, output_tokens: 0 });
    const result = await pending;
    expect(result.tokenUsage).toEqual({
      prompt: 1130,
      completion: 30,
      cached: 100,
      total: 1160,
      numRequests: 2,
    });
    expect(result.cost).toBeCloseTo(0.000897, 12);
  });

  it('prices the current turn from reported usage after a historical image', async () => {
    const image = {
      role: 'user',
      content: [{ type: 'input_image', image_url: 'data:image/jpeg;base64,AQ==' }],
    };
    const p = provider();
    const { result } = await turn(
      p,
      undefined,
      { input_tokens: 100, input_token_details: { image_tokens: 100 }, output_tokens: 0 },
      JSON.stringify([image]),
    );
    expect(result.cost).toBeCloseTo(0.0005, 12);
    const history = [
      image,
      { role: 'assistant', content: 'An image' },
      { role: 'user', content: 'Thanks' },
    ];
    const next = await turn(p, undefined, textUsage, JSON.stringify(history));
    expect(JSON.stringify(next.ws.events('conversation.item.create'))).not.toContain('input_image');
    expect(next.result.cost).toBeCloseTo(0.00004, 12);
  });

  it('prices a single response reported as metadata usage', async () => {
    vi.spyOn(OpenAiRealtimeProvider.prototype, 'callApi').mockResolvedValue({
      output: 'hello',
      metadata: {
        usage: { input_tokens: 100, input_token_details: { image_tokens: 100 }, output_tokens: 0 },
      },
    });
    const result = await provider().callApi('hello');
    expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 0, numRequests: 1 });
    expect(result.cost).toBeCloseTo(0.0005, 12);
  });

  it('falls back to delegate token counts when metadata has no usage', async () => {
    vi.spyOn(OpenAiRealtimeProvider.prototype, 'callApi').mockResolvedValue({
      output: 'hello',
      tokenUsage: { prompt: 1000, completion: 500, total: 1500, cached: 250 },
    });
    const result = await provider({}, mini).callApi('hello');
    expect(result.cost).toBeCloseTo(0.001665, 12);
  });

  it('leaves an unknown deployment unpriced', async () => {
    const { result } = await turn(provider({}, 'custom'));
    expect(result.cost).toBeUndefined();
  });
});
