import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache, getCache, withCacheNamespace } from '../../../src/cache';
import { AnthropicCompletionProvider } from '../../../src/providers/anthropic/completion';
import { AnthropicMessagesProvider } from '../../../src/providers/anthropic/messages';
import { mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { withCompletedCache } from '../openai/shared';
import { textResponse } from './wireMessage';

const send = mockHttp('ANTHROPIC_');
aroundEach(withCompletedCache);
afterEach(() => {
  vi.restoreAllMocks();
});
beforeEach(() => {
  send.mockImplementation(async (request) => {
    const text = 'reply ' + send.mock.calls.length;
    return Response.json(
      new URL(request.url).pathname === '/v1/complete' ? { completion: text } : textResponse(text),
    );
  });
  return mockProcessEnv({ ANTHROPIC_API_KEY: 'secret-key' });
});

describe.each([
  ['claude-2.1', AnthropicCompletionProvider],
  ['claude-sonnet-4-6', AnthropicMessagesProvider],
] as const)('%s response cache', (model, Provider) => {
  const prompt = 'private prompt';

  it('shares a private reply by label after key rotation and separates tenants, endpoints, prompts and sampling', async () => {
    const cache = getCache();
    const get = vi.spyOn(cache, 'get');
    const set = vi.spyOn(cache, 'set');
    const label = 'tenant-a';
    const first = new Provider(model, { label });
    const other = new Provider(model, { label: 'tenant-b' });
    const proxy = new Provider(model, {
      label,
      config: { apiBaseUrl: 'https://tenant-proxy.example' },
    });
    const rotated = new Provider(model, { config: { apiKey: 'rotated-secret' } });
    rotated.label = label;

    expect((await first.callApi(prompt)).output).toBe('reply 1');
    expect((await other.callApi(prompt)).output).toBe('reply 2');
    expect((await proxy.callApi(prompt)).output).toBe('reply 3');
    expect(new URL(send.mock.lastCall![0].url).host).toBe('tenant-proxy.example');
    expect(await rotated.callApi(prompt)).toMatchObject({ output: 'reply 1', cached: true });
    expect((await rotated.callApi('private prompt changed')).output).toBe('reply 4');
    expect(send.mock.lastCall![0].headers.get('x-api-key')).toBe('rotated-secret');
    rotated.config.temperature = 0.4;
    expect((await rotated.callApi(prompt)).output).toBe('reply 5');
    expect(await send.mock.lastCall![0].json()).toHaveProperty('temperature', 0.4);
    expect(await proxy.callApi(prompt)).toMatchObject({ output: 'reply 3', cached: true });
    expect(send).toHaveBeenCalledTimes(5);
    expect(set).toHaveBeenCalled();
    const keys = [...get.mock.calls, ...set.mock.calls].map(([key]) => key);
    expect(keys.join(' ')).not.toMatch(
      /private prompt|secret-key|rotated-secret|tenant-[ab]|tenant-proxy/,
    );
  });

  it('separates labeled clients when the ambient gateway changes after construction', async () => {
    const label = 'same-provider';
    const restore = mockProcessEnv({ ANTHROPIC_BASE_URL: 'https://first.example' });
    const first = new Provider(model, { label });
    restore();
    const second = new Provider(model, { label, config: { apiKey: 'second-key' } });

    expect((await first.callApi(prompt)).output).toBe('reply 1');
    expect((await second.callApi(prompt)).output).toBe('reply 2');
    expect(send.mock.calls.map(([request]) => new URL(request.url).hostname)).toEqual([
      'first.example',
      'api.anthropic.com',
    ]);
    expect(await first.callApi(prompt)).toMatchObject({ output: 'reply 1', cached: true });
    expect(await second.callApi(prompt)).toMatchObject({ output: 'reply 2', cached: true });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('reuses unlabeled replies only within the same client and repeat namespace', async () => {
    const get = vi.spyOn(getCache(), 'get');
    const set = vi.spyOn(getCache(), 'set');
    const first = new Provider(model);
    const other = new Provider(model, { config: { apiKey: 'other-key' } });
    const ask = (provider: typeof first, repeat = 0) =>
      withCacheNamespace('repeat:' + repeat, () => provider.callApi(prompt));
    expect((await ask(first)).output).toBe('reply 1');
    expect((await ask(other)).output).toBe('reply 2');
    expect((await ask(first, 1)).output).toBe('reply 3');
    expect(await ask(first)).toMatchObject({ output: 'reply 1', cached: true });
    expect(get).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  it.each([
    ['clearCache', clearCache],
    ['getCache().clear', () => getCache().clear()],
    ['namespaced clear', () => withCacheNamespace('repeat:0', () => getCache().clear())],
  ] as const)('refetches an unlabeled reply after %s', async (_, clear) => {
    const provider = new Provider(model);
    const ask = () => withCacheNamespace('repeat:0', () => provider.callApi(prompt));
    expect((await ask()).output).toBe('reply 1');
    expect(await ask()).toMatchObject({ output: 'reply 1', cached: true });
    await clear();
    expect((await ask()).output).toBe('reply 2');
  });

  it.each([undefined, 'tenant'])(
    'keeps the new reply when a pre-clear request finishes last (label %s)',
    async (label) => {
      const provider = new Provider(model, { label });
      const reply = send.getMockImplementation()!;
      send.mockImplementationOnce(async (request) => {
        const first = await reply(request);
        await clearCache();
        await provider.callApi(prompt);
        return first;
      });
      expect((await provider.callApi(prompt)).output).toBe('reply 1');
      expect(await provider.callApi(prompt)).toMatchObject({ output: 'reply 2', cached: true });
    },
  );

  it('expires an unlabeled reply after one second and keeps the replacement indefinitely at TTL zero', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    mockProcessEnv({ PROMPTFOO_CACHE_TTL: '1' });
    const provider = new Provider(model);
    expect((await provider.callApi(prompt)).output).toBe('reply 1');
    now.mockReturnValue(1999);
    expect(await provider.callApi(prompt)).toMatchObject({ output: 'reply 1', cached: true });
    now.mockReturnValue(2000);
    mockProcessEnv({ PROMPTFOO_CACHE_TTL: '0' });
    expect((await provider.callApi(prompt)).output).toBe('reply 2');
    now.mockReturnValue(1_000_000_000_000);
    expect(await provider.callApi(prompt)).toMatchObject({ output: 'reply 2', cached: true });
  });

  it.each(['scoped', 'captured ambient'] as const)(
    'sends %s tenant headers and bypasses both caches',
    async (source) => {
      const env = { ANTHROPIC_CUSTOM_HEADERS: 'X-Tenant: private' };
      const restore = mockProcessEnv(source === 'captured ambient' ? env : {});
      const options = { env: source === 'scoped' ? env : undefined };
      const labeled = new Provider(model, { ...options, label: 'tenant' });
      const unlabeled = new Provider(model, options);
      restore();
      const get = vi.spyOn(getCache(), 'get');
      const set = vi.spyOn(getCache(), 'set');
      for (const provider of [labeled, unlabeled]) {
        await provider.callApi(prompt);
        await provider.callApi(prompt);
      }
      expect(send.mock.calls.map(([request]) => request.headers.get('x-tenant'))).toEqual(
        Array(4).fill('private'),
      );
      expect(get).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalled();
    },
  );
});

it('reuses reordered gateway options but distinguishes ordered events and their serialized dates and bytes', async () => {
  const ask = (...events: object[]) =>
    new AnthropicMessagesProvider('claude-sonnet-4-6', {
      label: 'caller',
      config: { apiBaseUrl: 'https://gateway.example', extra_body: { events } },
    }).callApi('Q');
  const time = new Date('2026-01-01');
  const bytes = Buffer.from([1]);
  const event = { time, bytes };
  const end = { end: true };
  expect((await ask(event, end)).output).toBe('reply 1');
  expect(await ask({ bytes, time }, end)).toMatchObject({ output: 'reply 1', cached: true });
  expect((await ask(end, event)).output).toBe('reply 2');
  expect((await ask({ time: new Date('2027-06-15'), bytes }, end)).output).toBe('reply 3');
  expect((await ask({ time, bytes: { 0: 1 } }, end)).output).toBe('reply 4');
  expect((await ask({ time, bytes: Buffer.from([2]) }, end)).output).toBe('reply 5');
  expect(await send.mock.calls[0][0].json()).toHaveProperty('events', [
    { time: '2026-01-01T00:00:00.000Z', bytes: { type: 'Buffer', data: [1] } },
    end,
  ]);
});
