import Ajv from 'ajv';
import { describe, expect, it, vi } from 'vitest';
import {
  WebSocketProviderConfigInputJsonSchema,
  WebSocketProviderConfigInputSchema,
  WebSocketProviderOptionsInputJsonSchema,
  WebSocketProviderOptionsInputSchema,
} from '../../src/contracts';
import * as esm from '../../src/esm';
import { loadApiProvider } from '../../src/providers';
import { WebSocketProvider } from '../../src/providers/websocket';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { JAVASCRIPT_EXTENSIONS } from '../../src/validation/fileExtensions';

const ajv = new Ajv();
const validateConfig = ajv.compile(WebSocketProviderConfigInputJsonSchema);
const validateOptions = ajv.compile(WebSocketProviderOptionsInputJsonSchema);
const messageTemplate = '{"message": {{ prompt | dump }}}';
const url = 'wss://example.test/chat/{{ sessionId }}';
const targetId = '12345678-1234-1234-1234-123456789abc';

describe('portable WebSocket configuration', () => {
  it.each([
    { messageTemplate },
    {
      type: 'websocket',
      url,
      messageTemplate,
      headers: { Authorization: 'Bearer token' },
      protocols: ['chat', 'json'],
      timeoutMs: 300000,
      maxRetries: 0,
      stateful: false,
      transformResponse: 'data.output',
    },
    { messageTemplate, url: '{{ endpoint }}', protocols: 'chat,json', responseParser: 'data.text' },
    { messageTemplate, url: 'ws{{ "s" if secure else "" }}://example.test/chat' },
    { messageTemplate, url: 'ws{% if secure %}s{% endif %}://example.test/chat' },
    { messageTemplate, linkedTargetId: `promptfoo://provider/${targetId}` },
    { messageTemplate, linkedTargetId: '{{ env.TARGET }}' },
    { messageTemplate, linkedTargetId: 'promptfoo://provider/{{ env.TARGET_ID }}' },
    { messageTemplate, maxRetries: '0' },
    { messageTemplate, maxRetries: ' 002 ' },
    { messageTemplate, maxRetries: String(Number.MAX_SAFE_INTEGER) },
    { messageTemplate, maxRetries: "{{ env['RETRIES'] }}" },
    { messageTemplate, streamResponse: '(acc, event) => [acc, true]' },
    { messageTemplate, streamResponse: 'file://missing.js:collect' },
  ])('preserves serializable config without resolving it: %j', (config) => {
    expect(WebSocketProviderConfigInputSchema.parse(config)).toEqual(config);
    expect(validateConfig(config)).toBe(true);
    const options = { id: 'ws://example.test', label: 'chat', config };
    expect(WebSocketProviderOptionsInputSchema.parse(options)).toEqual(options);
    expect(validateOptions(options)).toBe(true);
  });

  it.each([
    {},
    { messageTemplate: '' },
    { messageTemplate: {} },
    { messageTemplate, headers: { Authorization: 1 } },
    { messageTemplate, protocols: ['chat', 1] },
    { messageTemplate, streamResponse: () => [] },
    { messageTemplate, transformResponse: () => 'output' },
    { messageTemplate, timeoutMs: -1 },
    { messageTemplate, maxRetries: 1.5 },
    { messageTemplate, maxRetries: '-1' },
    { messageTemplate, maxRetries: '1.5' },
    { messageTemplate, maxRetries: ' ' },
    { messageTemplate, maxRetries: String(Number.MAX_SAFE_INTEGER + 1) },
    { messageTemplate, maxRetries: '{{ retries }}' },
    { messageTemplate, linkedTargetId: targetId },
    { messageTemplate, linkedTargetId: 123 },
    { messageTemplate, linkedTargetId: 'promptfoo://provider/' },
    { messageTemplate, body: 'not a WebSocket option' },
    { messageTemplate, url: 'https://example.test' },
    { messageTemplate, url: 'https://example.test/{{ path }}' },
  ])('rejects invalid config in both forms: %j', (config) => {
    expect(WebSocketProviderConfigInputSchema.safeParse(config).success).toBe(false);
    expect(validateConfig(config)).toBe(false);
    const options = { id: 'ws://example.test', config };
    expect(WebSocketProviderOptionsInputSchema.safeParse(options).success).toBe(false);
    expect(validateOptions(options)).toBe(false);
  });

  it('preserves a templated zero retry budget through loading and scheduling', async () => {
    const input = {
      id: 'websocket',
      env: { RETRIES: '0' },
      config: {
        url: 'ws{{ "s" if secure else "" }}://example.test/chat',
        messageTemplate,
        maxRetries: '{{ env.RETRIES }}',
      },
    };
    expect(validateOptions(input)).toBe(true);
    const options = WebSocketProviderOptionsInputSchema.parse(input);
    const provider = await loadApiProvider(options.id, { options });
    expect(provider.config.maxRetries).toBe('0');
    const scheduler = new RateLimitRegistry({ maxConcurrency: 1 });
    const call = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
    try {
      await expect(scheduler.execute(provider, call)).rejects.toThrow('reset');
      expect(call).toHaveBeenCalledTimes(1);
    } finally {
      scheduler.dispose();
    }
  });

  it.each([
    { id: 'ws://example.test', config: { messageTemplate } },
    ...JAVASCRIPT_EXTENSIONS.map((ext) => ({
      id: `wss://example.test/echo.${ext}`,
      config: { messageTemplate },
    })),
    { id: 'ws://example.test/chat?name=echo.MtS', config: { messageTemplate } },
    { id: 'wss://example.test/echo.js?channel=test', config: { messageTemplate } },
    { id: 'websocket', config: { messageTemplate, url: 'wss://example.test/echo.js' } },
    { id: 'wss://example.test/echo.py', config: { messageTemplate } },
    { id: 'ws://example.test/echo.go', config: { messageTemplate } },
    { id: url, config: { messageTemplate } },
    { id: 'ws://original.test', config: { messageTemplate, url } },
    ...['websocket', 'ws', 'wss'].map((id) => ({ id, config: { url, messageTemplate } })),
  ])('routes $id through the CLI loader with the same destination', async (input) => {
    const options = WebSocketProviderOptionsInputSchema.parse(input);
    expect(validateOptions(input)).toBe(true);
    const provider = await loadApiProvider(options.id, { options });
    expect(provider).toBeInstanceOf(WebSocketProvider);
    expect(provider).toMatchObject({ url: options.config.url ?? options.id });
  });

  it.each([
    { id: 'ws://example.test' },
    { id: 'websocket', config: { url } },
    ...[
      'websocket',
      'ws',
      'wss',
      'ws://',
      'wss:///path',
      '{{ endpoint }}',
      'ws{{ suffix }}://example.test',
      'https://example.test',
    ].map((id) => ({ id, config: { messageTemplate } })),
    { id: 'websocket', config: { url: '', messageTemplate } },
    { id: 'websocket:other', config: { url, messageTemplate } },
    { id: url, config: { messageTemplate }, unknown: true },
  ])('rejects incomplete or unsupported provider entries: %j', (input) => {
    expect(WebSocketProviderOptionsInputSchema.safeParse(input).success).toBe(false);
    expect(validateOptions(input)).toBe(false);
  });
});

describe('WebSocket URL and module routing', () => {
  it('routes an environment-rendered WebSocket URL before checking module extensions', async () => {
    const provider = await loadApiProvider('wss://example.test/{{ env.SOCKET_PATH }}', {
      env: { SOCKET_PATH: 'echo.js' },
      options: { config: { messageTemplate: '{{ prompt }}' } },
    });
    expect(provider).toMatchObject({ url: 'wss://example.test/echo.js' });
  });

  it.each(['./echo.js', 'file://echo.mts', './ws://echo.js', 'ws:echo.js'])(
    'keeps the module loader for %s',
    async (id) => {
      const importer = vi.spyOn(esm, 'importModule').mockRejectedValue(new Error('module route'));
      try {
        await expect(loadApiProvider(id)).rejects.toThrow('module route');
        expect(importer).toHaveBeenCalledTimes(1);
      } finally {
        importer.mockRestore();
      }
    },
  );
});
