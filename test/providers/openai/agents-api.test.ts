import { trace } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import logger from '../../../src/logger';
import { OpenAiAgentsApiProvider } from '../../../src/providers/openai/agents-api';
import { withGenAISpan } from '../../../src/providers/tracing';
import * as otelSdk from '../../../src/tracing/otelSdk';
import { getTraceStore } from '../../../src/tracing/store';
import { fetchWithRetries } from '../../../src/util/fetch/index';
import { checkProviderApiKeys } from '../../../src/util/provider';
import { createDeferred, mockProcessEnv } from '../../util/utils';

const createGatewayKeyEnvironment = () => ({
  OPENAI_API_KEY: 'ambient-openai-key',
  GATEWAY_OPENAI_KEY: 'explicit-gateway-key',
});

const createGatewayHeaderConfig = () => ({
  config: {
    apiBaseUrl: 'https://gateway.example/v1',
    headers: { 'api-key': 'gateway-credential' },
  },
});

const createAgentModelContext = () => ({
  vars: {},
  prompt: { raw: 'hi', label: 'test', config: { agent: { model: 'gpt-5.6' } } },
});

vi.mock('../../../src/util/fetch/index', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchWithRetries: vi.fn(),
}));

vi.mock('../../../src/providers/tracing', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/providers/tracing')>();
  return { ...actual, withGenAISpan: vi.fn(actual.withGenAISpan) };
});

const usage = {
  input_tokens: 100,
  output_tokens: 20,
  total_tokens: 120,
  input_tokens_details: { cached_tokens: 40, cache_write_tokens: 0 },
  output_tokens_details: { reasoning_tokens: 5 },
};
const usageCountFields = [
  'input_tokens',
  'output_tokens',
  'total_tokens',
  'cached_tokens',
  'reasoning_tokens',
] as const;
/** Replace one count, including the cached and reasoning counts nested in usage details. */
const usageWith = (
  field: (typeof usageCountFields)[number],
  count: unknown,
  base: object = usage,
) => ({
  ...base,
  ...(field === 'cached_tokens'
    ? { input_tokens_details: { cached_tokens: count } }
    : field === 'reasoning_tokens'
      ? { output_tokens_details: { reasoning_tokens: count } }
      : { [field]: count }),
});
const session = { id: 'sess_test', status: 'idle', agent: { model: 'gpt-6-astra' }, usage };
const turn = { id: 'turn_test', status: 'completed', subagent_id: null, usage };
const message = {
  id: 'msg_final',
  type: 'message',
  role: 'assistant',
  phase: 'final_answer',
  status: 'completed',
  turn_id: turn.id,
  content: [{ type: 'output_text', text: '42' }],
};
const page = (data: unknown[], more = false, lastId: string | null = null) => ({
  data,
  has_more: more,
  last_id: lastId,
});
const json = (data: unknown) => new Response(JSON.stringify(data));
const apiError = (status: number, message: string) =>
  new Response(JSON.stringify({ error: { message } }), { status });

function defaultResponse(pathname: string, method?: string) {
  if (method === 'DELETE') {
    return json({ deleted: true });
  }
  if (pathname.endsWith('/turns/turn_test')) {
    return json(turn);
  }
  if (pathname.endsWith('/turns')) {
    return json(page([turn]));
  }
  if (pathname.endsWith('/subagents')) {
    return json(page([]));
  }
  if (pathname.endsWith('/items')) {
    return json(page([message]));
  }
  return json(session);
}

/** Override selected API routes; unmatched requests use the default successful session. */
function mockApi(route: (pathname: string, method: string) => Response | undefined) {
  vi.mocked(fetchWithRetries).mockImplementation(async (url, options) => {
    const pathname = new URL(String(url)).pathname;
    const method = options?.method ?? 'GET';
    return route(pathname, method) ?? defaultResponse(pathname, method);
  });
}

const calls = () =>
  vi.mocked(fetchWithRetries).mock.calls.map(([url, options]) => ({
    pathname: new URL(String(url)).pathname,
    method: options?.method ?? 'GET',
    options,
  }));

const withoutUsage = (pathname: string, method: string) => {
  if (method === 'DELETE') {
    return undefined;
  }
  if (pathname.endsWith('/turns/turn_test')) {
    return json({ ...turn, usage: null });
  }
  if (pathname.endsWith('/turns')) {
    return json(page([{ ...turn, usage: null }]));
  }
  return pathname.endsWith('/sess_test') || pathname.endsWith('/sessions')
    ? json({ ...session, usage: null })
    : undefined;
};

describe('OpenAiAgentsApiProvider', () => {
  let restoreEnv: () => void;

  beforeEach(() => {
    // Endpoint and organization overrides from the outer shell would change URLs and headers.
    restoreEnv = mockProcessEnv({
      OPENAI_API_KEY: undefined,
      OPENAI_API_HOST: undefined,
      OPENAI_API_BASE_URL: undefined,
      OPENAI_BASE_URL: undefined,
      OPENAI_ORGANIZATION: undefined,
    });
    vi.mocked(fetchWithRetries).mockReset();
    vi.mocked(fetchWithRetries).mockImplementation(async (url, options) =>
      defaultResponse(new URL(String(url)).pathname, options?.method),
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    restoreEnv();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function provider(
    config: NonNullable<ConstructorParameters<typeof OpenAiAgentsApiProvider>[1]>['config'] = {},
  ) {
    return new OpenAiAgentsApiProvider('', { config: { apiKey: 'test-key', ...config } });
  }

  it('creates an isolated session, reads its final answer and usage, and deletes it', async () => {
    const result = await provider().callApi('Compute six times seven');
    expect(result).toMatchObject({
      output: '42',
      cached: false,
      tokenUsage: {
        prompt: 100,
        completion: 20,
        total: 120,
        cached: 40,
        completionDetails: { reasoning: 5 },
      },
      metadata: { sessionId: session.id, turnId: turn.id, sessionDeleted: true },
    });
    expect(result.cost).toBeGreaterThan(0);
    // Single-agent sessions neither read nor mark subagent usage.
    expect(result.metadata).not.toHaveProperty('usageMayExcludeSubagents');
    expect(result.metadata).not.toHaveProperty('subagentUsage');
    const [url, request, , retries] = vi.mocked(fetchWithRetries).mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/agents/sessions');
    expect(JSON.parse(request!.body as string)).toEqual({
      agent: { model: 'gpt-6-astra' },
      environment: { type: 'none' },
      input: 'Compute six times seven',
      stream: false,
    });
    expect(new Headers(request!.headers).get('OpenAI-Beta')).toBe('agents=v1');
    expect(new Headers(request!.headers).get('Authorization')).toBe('Bearer test-key');
    expect(retries).toBe(0);
    expect(vi.mocked(fetchWithRetries).mock.calls.at(-1)?.[1]?.method).toBe('DELETE');
  });

  describe('published artifacts', () => {
    const path = '/workspace/outputs/report.bin';
    const artifact = {
      id: 'art_test',
      session_id: session.id,
      turn_id: turn.id,
      path,
      size_bytes: 7,
    };
    const endpoint = `/v1/agents/sessions/${session.id}/artifacts`;

    it.each([
      { paths: [path, path] },
      { paths: ['/workspace/outputs/../secret'] },
      { paths: ['relative.bin'] },
      { paths: Array.from({ length: 9 }, (_, i) => `/workspace/outputs/${i}.bin`) },
    ])('rejects invalid artifact paths: $paths', ({ paths }) => {
      expect(() => provider({ artifactPaths: paths })).toThrow('artifactPaths');
      expect(fetchWithRetries).not.toHaveBeenCalled();
    });

    it('renders a whole artifact path from the test row before collecting it', async () => {
      mockApi((pathname) => {
        if (pathname === endpoint) {
          return json(page([artifact]));
        }
        return pathname.endsWith('/art_test/content') ? new Response('example') : undefined;
      });
      const agent = provider({ artifactPaths: ['{{outputPath}}'] });
      const result = await agent.callApi('hi', {
        vars: { outputPath: path },
        prompt: { raw: 'hi', label: 'hi' },
      });
      expect(result.error).toBeUndefined();
      expect(result.metadata?.artifacts).toMatchObject([
        { path, status: 'available', sizeBytes: 7 },
      ]);
    });

    it.each(['unresolved', 'traversal'])(
      'rejects an %s path before creating a session',
      async (kind) => {
        const agent = provider({ artifactPaths: ['{{outputPath}}'] });
        const context =
          kind === 'unresolved'
            ? undefined
            : {
                vars: { outputPath: '/workspace/outputs/../secret' },
                prompt: { raw: 'hi', label: 'hi' },
              };
        const result = await agent.callApi('hi', context);
        expect(result.error).toContain('artifactPaths');
        expect(fetchWithRetries).not.toHaveBeenCalled();
      },
    );

    it('rejects a prompt override whose two variables render to the same path', async () => {
      const result = await provider({ artifactPaths: [path] }).callApi('hi', {
        vars: { first: path, second: path },
        prompt: { raw: 'hi', label: 'hi', config: { artifactPaths: ['{{first}}', '{{second}}'] } },
      });
      expect(result.error).toContain('artifactPaths');
      expect(fetchWithRetries).not.toHaveBeenCalled();
    });

    it('starts artifact reads before optional usage and encodes opaque IDs without redirects', async () => {
      const id = 'artifact.release-1/β?rev=2';
      let listed = false;
      mockApi((pathname, method) => {
        if (pathname === endpoint) {
          listed = true;
          return json(page([{ ...artifact, id }]));
        }
        if (pathname.endsWith('/content')) {
          return new Response('example');
        }
        return listed ? undefined : withoutUsage(pathname, method);
      });
      const result = await provider({ artifactPaths: [path], usageTimeoutMs: 100 }).callApi('hi');
      expect(result.metadata?.artifacts).toMatchObject([{ path, status: 'available' }]);
      const requests = calls();
      expect(requests.findIndex((call) => call.pathname === endpoint)).toBeLessThan(
        requests.findIndex((call) => call.pathname.endsWith('/turns/turn_test')),
      );
      expect(requests.find((call) => call.pathname.endsWith('/content'))).toMatchObject({
        pathname: `${endpoint}/${encodeURIComponent(id)}/content`,
        options: { redirect: 'manual' },
      });
    });

    it('rejects content redirected to another artifact on the same origin', async () => {
      mockApi((pathname) => {
        if (pathname === endpoint) {
          return json(page([artifact]));
        }
        if (pathname.endsWith('/content')) {
          return new Response(null, {
            status: 302,
            headers: { Location: `${endpoint}/other/content` },
          });
        }
        return undefined;
      });
      const result = await provider({ artifactPaths: [path] }).callApi('hi');
      expect(result.metadata?.artifacts).toEqual([{ path, status: 'unavailable' }]);
      expect(result.output).toBe('42');
    });

    it('does not request or record artifacts by default', async () => {
      const result = await provider().callApi('hi');
      expect(result.metadata).not.toHaveProperty('artifacts');
      expect(calls().some(({ pathname }) => pathname.includes('/artifacts'))).toBe(false);
    });

    it('hashes the requested root-turn bytes using the session credentials before deletion', async () => {
      const missing = '/workspace/outputs/missing.bin';
      const bytes = Uint8Array.from([0, 128, 255, 97, 114, 116, 10]);
      vi.mocked(fetchWithRetries).mockImplementation(async (url, options) => {
        const { pathname, searchParams } = new URL(String(url));
        if (pathname === endpoint) {
          if (!searchParams.has('after')) {
            return json({
              data: [
                { ...artifact, id: 'art_foreign', session_id: 'sess_other' },
                { ...artifact, id: 'art_child', turn_id: 'turn_child' },
              ],
              has_more: true,
            });
          }
          expect(searchParams.get('after')).toBe('art_child');
          return json(
            page([
              artifact,
              { ...artifact, id: 'art_other', path: missing, turn_id: 'turn_child' },
            ]),
          );
        }
        if (pathname === `${endpoint}/art_test/content`) {
          return new Response(bytes);
        }
        return defaultResponse(pathname, options?.method);
      });
      const agent = new OpenAiAgentsApiProvider('', {
        env: { OPENAI_API_KEY: 'provider-scoped-key' },
        config: { apiBaseUrl: 'https://gateway.example/v1', artifactPaths: [path, missing] },
      });
      const result = await agent.callApi('hi');
      expect(result.error).toBeUndefined();
      expect(result.metadata?.sessionDeleted).toBe(true);
      expect(result.metadata?.artifacts).toEqual([
        {
          path,
          status: 'available',
          sizeBytes: bytes.length,
          sha256: '7b16924509e220adba59ed291ae37641a335bb3ae7e619afc868c1e65f72cb6e',
        },
        { path: missing, status: 'missing' },
      ]);
      expect(
        calls()
          .filter(({ pathname }) => pathname.endsWith('/content'))
          .map(({ pathname }) => pathname),
      ).toEqual([`${endpoint}/art_test/content`]);
      for (const [url, options] of vi.mocked(fetchWithRetries).mock.calls) {
        expect(new URL(String(url)).origin).toBe('https://gateway.example');
        expect(new Headers(options!.headers).get('authorization')).toBe(
          'Bearer provider-scoped-key',
        );
        expect(options?.restrictCloudAuthRedirects).toBe(true);
      }
      expect(calls().at(-1)?.method).toBe('DELETE');
      expect(JSON.stringify(result)).not.toContain('provider-scoped-key');
    });

    it.each(['list', 'content'])(
      'preserves the answer and cleanup on %s failure',
      async (stage) => {
        mockApi((pathname) => {
          if (pathname === endpoint) {
            return stage === 'list'
              ? apiError(403, 'sensitive backend detail')
              : json(page([artifact]));
          }
          return pathname.endsWith('/content')
            ? apiError(403, 'sensitive backend detail')
            : undefined;
        });
        const result = await provider({ artifactPaths: [path] }).callApi('hi');
        expect(result.error).toBeUndefined();
        expect(result).toMatchObject({
          output: '42',
          metadata: { sessionDeleted: true, artifacts: [{ path, status: 'unavailable' }] },
        });
        expect(JSON.stringify(result)).not.toContain('sensitive backend detail');
      },
    );

    it.each([
      { description: 'unsafe ID', data: [{ ...artifact, id: '..' }] },
      { description: 'file over 1 MiB', data: [{ ...artifact, size_bytes: 1024 * 1024 + 1 }] },
      { description: 'ambiguous path', data: [artifact, { ...artifact, id: 'art_duplicate' }] },
    ])('rejects $description before requesting content', async ({ data }) => {
      mockApi((pathname) => (pathname === endpoint ? json(page(data)) : undefined));
      const result = await provider({ artifactPaths: [path] }).callApi('hi');
      expect(result.error).toBeUndefined();
      expect(result.metadata).toMatchObject({
        sessionDeleted: true,
        artifacts: [{ path, status: 'unavailable' }],
      });
      expect(calls().some(({ pathname }) => pathname.endsWith('/content'))).toBe(false);
    });

    it.each([
      { data: [] },
      { data: [], has_more: true, last_id: 123 },
      { data: [], has_more: true },
      { data: [{ ...artifact, id: ' ' }], has_more: true },
      { data: [{ ...artifact, id: undefined }], has_more: true, last_id: 'art_other' },
      { data: [artifact], has_more: true, last_id: ' ' },
      { data: [artifact], has_more: true, last_id: 'art_other' },
    ])(
      'requires valid pagination information to attest to a missing artifact: %j',
      async (listing) => {
        mockApi((pathname) => (pathname === endpoint ? json(listing) : undefined));
        const result = await provider({ artifactPaths: [path] }).callApi('hi');
        expect(result.metadata).toMatchObject({
          artifacts: [{ path, status: 'unavailable' }],
          sessionDeleted: true,
        });
        expect(calls().filter(({ pathname }) => pathname === endpoint)).toHaveLength(1);
      },
    );

    it('rejects a repeated artifact cursor derived from the final item', async () => {
      const cursors: (string | null)[] = [];
      vi.mocked(fetchWithRetries).mockImplementation(async (url, options) => {
        const { pathname, searchParams } = new URL(String(url));
        if (pathname === endpoint) {
          cursors.push(searchParams.get('after'));
          return json({ data: [artifact], has_more: true });
        }
        return defaultResponse(pathname, options?.method);
      });
      const result = await provider({ artifactPaths: [path] }).callApi('hi');
      expect(result.metadata).toMatchObject({
        artifacts: [{ path, status: 'unavailable' }],
        sessionDeleted: true,
      });
      expect(cursors).toEqual([null, artifact.id]);
      expect(calls().some(({ pathname }) => pathname.endsWith('/content'))).toBe(false);
    });

    it.each([false, true])(
      'rejects duplicate artifact IDs before reading content (across pages: %s)',
      async (acrossPages) => {
        const otherPath = { ...artifact, path: '/workspace/outputs/other.bin' };
        let reads = 0;
        mockApi((pathname) => {
          if (pathname === endpoint) {
            reads++;
            if (!acrossPages) {
              return json(page([otherPath, artifact]));
            }
            return reads === 1
              ? json(page([otherPath], true, artifact.id))
              : json(page([artifact]));
          }
          return pathname.endsWith('/content') ? new Response('example') : undefined;
        });
        const result = await provider({ artifactPaths: [path] }).callApi('hi');
        expect(result.metadata).toMatchObject({
          artifacts: [{ path, status: 'unavailable' }],
          sessionDeleted: true,
        });
        expect(calls().some(({ pathname }) => pathname.endsWith('/content'))).toBe(false);
      },
    );

    it.each([
      { field: 'session', data: [{ ...artifact, session_id: undefined }], status: 'unavailable' },
      { field: 'relative path', data: [{ ...artifact, path: 'other' }], status: 'unavailable' },
      { field: 'turn', data: [{ ...artifact, turn_id: undefined }], status: 'unavailable' },
      { field: 'path', data: [{ ...artifact, path: undefined }], status: 'unavailable' },
      { field: 'record', data: [null], status: 'unavailable' },
      {
        field: 'unknown session alongside exact match',
        data: [{ ...artifact, session_id: undefined }, artifact],
        status: 'unavailable',
      },
      {
        field: 'session with known different path',
        data: [{ ...artifact, path: '/workspace/outputs/other', session_id: undefined }],
        status: 'missing',
      },
      {
        field: 'path with known different session',
        data: [{ ...artifact, path: undefined, session_id: 'sess_other' }],
        status: 'missing',
      },
    ])(
      'handles an incomplete $field without downloading an unidentified artifact',
      async ({ data, status }) => {
        mockApi((pathname) => (pathname === endpoint ? json(page(data)) : undefined));
        const result = await provider({ artifactPaths: [path] }).callApi('hi');
        expect(result.error).toBeUndefined();
        expect(result.metadata).toMatchObject({
          sessionDeleted: true,
          artifacts: [{ path, status }],
        });
        expect(calls().some(({ pathname }) => pathname.endsWith('/content'))).toBe(false);
      },
    );

    it('preserves the completed turn if the session deadline expires during collection', async () => {
      vi.useFakeTimers();
      vi.mocked(fetchWithRetries).mockImplementation(async (url, options) => {
        const { pathname } = new URL(String(url));
        if (pathname === endpoint) {
          return json(page([artifact]));
        }
        if (pathname.endsWith('/content')) {
          const signal = options!.signal!;
          return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        return defaultResponse(pathname, options?.method);
      });
      const pending = provider({ artifactPaths: [path], timeoutMs: 25 }).callApi('hi');
      await vi.advanceTimersByTimeAsync(25);
      const result = await pending;
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({
        output: '42',
        metadata: { sessionDeleted: true, artifacts: [{ path, status: 'unavailable' }] },
      });
    });

    it('cancels an oversized download even when the list advertises a small file', async () => {
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(256 * 1024));
        },
        cancel,
      });
      mockApi((pathname) => {
        if (pathname === endpoint) {
          return json(page([artifact]));
        }
        return pathname.endsWith('/content') ? new Response(body) : undefined;
      });
      const result = await provider({ artifactPaths: [path] }).callApi('hi');
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({
        output: '42',
        metadata: { sessionDeleted: true, artifacts: [{ path, status: 'unavailable' }] },
      });
      expect(cancel).toHaveBeenCalledOnce();
    });
  });

  describe('hosted trace export', () => {
    const localTraceId = 'f'.repeat(32);
    const wrapperId = 'e'.repeat(16);
    const row = {
      vars: {},
      prompt: { raw: 'hi', label: 'hi' },
      traceparent: `00-${localTraceId}-${'a'.repeat(16)}-01`,
    };
    function recordWrapper(localExporter = true) {
      vi.spyOn(otelSdk, 'hasLocalSpanExporter').mockReturnValue(localExporter);
      vi.spyOn(getTraceStore(), 'getTraceMetadata').mockResolvedValue({});
      const span = trace.wrapSpanContext({
        traceId: localTraceId,
        spanId: wrapperId,
        traceFlags: 1,
      });
      vi.spyOn(span, 'isRecording').mockReturnValue(true);
      vi.mocked(withGenAISpan).mockImplementationOnce((_ctx, run) => run(span));
      return vi.spyOn(span, 'setAttribute');
    }

    function published(status = 'complete') {
      const root = {
        name: 'invoke_agent',
        traceId: 'b'.repeat(32),
        spanId: 'c'.repeat(16),
        startTimeUnixNano: '1700000000000000000',
        endTimeUnixNano: '1700000000025000000',
        attributes: [
          { key: 'gen_ai.operation.name', value: { stringValue: 'invoke_agent' } },
          {
            key: 'openai.managed_agents.trace.completeness',
            value: {
              stringValue: JSON.stringify({ status, missing_outputs: [], ordering_issues: [] }),
            },
          },
        ],
      };
      return {
        id: turn.id,
        session_id: session.id,
        otlp: { resourceSpans: [{ scopeSpans: [{ spans: [root] }] }] },
      };
    }

    it.each([undefined, null, '', ' ', '..'])(
      'rejects a completed root turn with invalid ID %j before collecting evidence',
      async (id) => {
        recordWrapper();
        const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
        mockApi((pathname) => {
          if (pathname.endsWith('/turns')) {
            return json(page([{ ...turn, id }]));
          }
          if (pathname.endsWith('/items')) {
            return json(page([{ ...message, turn_id: id }]));
          }
          if (pathname.endsWith('/traces')) {
            return json(page([{ ...published(), id }]));
          }
          return pathname.endsWith('/artifacts') ? json(page([])) : undefined;
        });
        const result = await provider({
          hostedTrace: true,
          artifactPaths: ['/workspace/outputs/file'],
          retainSession: true,
        }).callApi('hi', row);
        expect(result.error).toMatch(/turn ID/i);
        expect(result.output).toBeUndefined();
        expect(result.metadata).toMatchObject({ sessionCancelled: true, sessionDeleted: true });
        expect(calls().some(({ pathname }) => /\/(items|traces|artifacts)$/.test(pathname))).toBe(
          false,
        );
        expect(addSpans).not.toHaveBeenCalled();
      },
    );

    it('requests no native traces for wrapper-only and untraced rows', async () => {
      const attributes = recordWrapper();
      const wrapperOnly = await provider().callApi('hi', row);
      expect(attributes).not.toHaveBeenCalledWith('promptfoo.openai.hosted_trace_requested', true);
      expect(wrapperOnly.metadata).not.toHaveProperty('hostedTrace');
      const untraced = await provider({ hostedTrace: true }).callApi('hi');
      expect(untraced).toMatchObject({
        output: '42',
        metadata: { sessionDeleted: true, hostedTrace: { status: 'unavailable' } },
      });
      expect(calls().some((request) => request.pathname.endsWith('/traces'))).toBe(false);
    });

    it('skips the hosted export when the local span exporter is disabled', async () => {
      vi.stubEnv('PROMPTFOO_OTEL_LOCAL_EXPORT', 'false');
      const attributes = recordWrapper();
      const addSpans = vi.spyOn(getTraceStore(), 'addSpans');
      const result = await provider({ hostedTrace: true }).callApi('hi', row);
      expect(attributes).toHaveBeenCalledWith('promptfoo.openai.hosted_trace_requested', true);
      expect(result).toMatchObject({
        output: '42',
        metadata: {
          sessionDeleted: true,
          hostedTrace: { status: 'unavailable', reason: expect.stringContaining('local') },
        },
      });
      expect(calls().some((request) => request.pathname.endsWith('/traces'))).toBe(false);
      expect(addSpans).not.toHaveBeenCalled();
    });

    it('skips an import when a concurrent evaluation initialized an external-only SDK', async () => {
      vi.stubEnv('PROMPTFOO_OTEL_LOCAL_EXPORT', 'true');
      recordWrapper(false);
      const result = await provider({ hostedTrace: true }).callApi('hi', row);
      expect(result).toMatchObject({
        output: '42',
        metadata: {
          sessionDeleted: true,
          hostedTrace: {
            status: 'unavailable',
            reason: expect.stringContaining('no local span exporter'),
          },
        },
      });
      expect(calls().some((request) => request.pathname.endsWith('/traces'))).toBe(false);
      expect(getTraceStore().getTraceMetadata).not.toHaveBeenCalled();
    });

    it('downloads this session and root turn on later pages before deleting it', async () => {
      vi.useFakeTimers();
      recordWrapper();
      const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
      const requests = vi.mocked(fetchWithRetries);
      let poll = 0;
      requests.mockImplementation(async (url, options) => {
        const { pathname, searchParams } = new URL(String(url));
        if (pathname.endsWith('/traces')) {
          const after = searchParams.get('after');
          if (!after) {
            poll++;
            if (poll === 1) {
              return json(page([]));
            }
            if (poll === 2) {
              return json(page([published('partial')]));
            }
            return json({ data: [{ id: 'other-turn', session_id: session.id }], has_more: true });
          }
          if (after === 'other-turn') {
            return json(
              page([{ id: 'foreign-turn', session_id: 'other-session' }], true, 'foreign-turn'),
            );
          }
          expect(after).toBe('foreign-turn');
          return json(page([published()]));
        }
        if (options?.method === 'DELETE') {
          expect(poll).toBe(3);
        }
        return defaultResponse(pathname, options?.method);
      });
      const pending = provider({ hostedTrace: true, pollIntervalMs: 10 }).callApi('hi', row);
      await vi.advanceTimersByTimeAsync(20);
      await expect(pending).resolves.toMatchObject({
        latencyMs: 0,
        output: '42',
        metadata: {
          sessionDeleted: true,
          hostedTrace: {
            source: 'openai:agents-api',
            status: 'imported',
            spanCount: 1,
            errorStatusComplete: true,
            includeToolArguments: false,
            toolArgumentsComplete: false,
          },
        },
      });
      expect(poll).toBe(3);
      expect(addSpans).toHaveBeenCalledOnce();
      expect(addSpans).toHaveBeenCalledWith(
        localTraceId,
        [expect.objectContaining({ name: 'invoke_agent', parentSpanId: wrapperId })],
        { abortSignal: expect.any(AbortSignal), deadline: expect.any(Number) },
      );
    });

    it('rejects a hosted trace page with conflicting continuation IDs before storing it', async () => {
      recordWrapper();
      const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
      let pages = 0;
      mockApi((pathname) => {
        if (!pathname.endsWith('/traces')) {
          return undefined;
        }
        return ++pages === 1 ? json(page([published()], true, 'unrelated-turn')) : json(page([]));
      });
      const result = await provider({ hostedTrace: true }).callApi('hi', row);
      expect(result.metadata).toMatchObject({
        hostedTrace: { status: 'unavailable' },
        sessionDeleted: true,
      });
      expect(pages).toBe(1);
      expect(addSpans).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      'rejects duplicate trace IDs before storing spans (across pages: %s)',
      async (acrossPages) => {
        recordWrapper();
        const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
        const valid = published();
        const otherSession = { ...valid, session_id: 'other-session' };
        let reads = 0;
        mockApi((pathname) => {
          if (!pathname.endsWith('/traces')) {
            return undefined;
          }
          reads++;
          if (!acrossPages) {
            return json(page([otherSession, valid]));
          }
          return reads === 1 ? json(page([otherSession], true, valid.id)) : json(page([valid]));
        });
        const result = await provider({ hostedTrace: true }).callApi('hi', row);
        expect(result.metadata).toMatchObject({
          hostedTrace: { status: 'unavailable' },
          sessionDeleted: true,
        });
        expect(addSpans).not.toHaveBeenCalled();
      },
    );

    it.each([
      { owner: session.id, expected: 'unavailable' },
      { owner: 'other-session', expected: 'imported' },
    ])(
      'checks ownership before ignoring a missing trace ID ($owner)',
      async ({ owner, expected }) => {
        recordWrapper();
        const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
        const records = [published(), { session_id: owner }];
        mockApi((pathname) => (pathname.endsWith('/traces') ? json(page(records)) : undefined));
        const result = await provider({ hostedTrace: true }).callApi('hi', row);
        expect(result.metadata).toMatchObject({
          hostedTrace: { status: expected },
          sessionDeleted: true,
        });
        expect(addSpans).toHaveBeenCalledTimes(expected === 'imported' ? 1 : 0);
      },
    );

    it.each(['parent arrives', 'parent absent', 'cycle', 'duplicate'])(
      'polls only repairable disconnected snapshots (%s)',
      async (outcome) => {
        vi.useFakeTimers();
        recordWrapper();
        const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
        let polls = 0;
        mockApi((pathname) => {
          if (!pathname.endsWith('/traces')) {
            return undefined;
          }
          polls++;
          const resource = published();
          const spans = resource.otlp.resourceSpans[0].scopeSpans[0].spans;
          const [root] = spans;
          const parentSpanId = '8'.repeat(16);
          const child = {
            ...root,
            spanId: 'd'.repeat(16),
            parentSpanId,
            attributes: [{ key: 'gen_ai.operation.name', value: { stringValue: 'chat' } }],
          };
          spans.push(child);
          if (outcome === 'parent arrives' && polls > 1) {
            const parent = { ...child, spanId: parentSpanId, parentSpanId: root.spanId };
            spans.push(parent);
          } else if (outcome === 'cycle') {
            const cycle = { ...child, spanId: '9'.repeat(16), parentSpanId: '9'.repeat(16) };
            spans.push(cycle);
          } else if (outcome === 'duplicate') {
            spans.push(child);
          }
          return json(page([resource]));
        });
        const pending = provider({ hostedTrace: { timeoutMs: 25 }, pollIntervalMs: 10 }).callApi(
          'hi',
          row,
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(addSpans).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(25);
        const result = await pending;
        expect(result).toMatchObject({ output: '42', metadata: { sessionDeleted: true } });
        if (outcome === 'parent arrives') {
          expect(polls).toBe(2);
          expect(result.metadata?.hostedTrace).toMatchObject({ status: 'imported', spanCount: 3 });
          expect(addSpans).toHaveBeenCalledOnce();
        } else {
          expect(polls).toBe(outcome === 'parent absent' ? 3 : 1);
          expect(result.metadata?.hostedTrace).toMatchObject({ status: 'unavailable' });
          expect(addSpans).not.toHaveBeenCalled();
        }
      },
    );

    it.each([
      'latest',
      'provider deadline',
      'later empty page',
      'denied',
      'orphan',
      'unmatched',
      'cancelled',
    ] as const)(
      'retains only validated partial evidence after a deadline (%s)',
      async (outcome) => {
        vi.useFakeTimers();
        recordWrapper();
        const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
        const controller = new AbortController();
        const expectPartial =
          outcome === 'latest' || outcome === 'provider deadline' || outcome === 'later empty page';
        let polls = 0;
        mockApi((path) => {
          if (!path.endsWith('/traces')) {
            return undefined;
          }
          polls++;
          if (outcome === 'later empty page' && polls > 2) {
            return json(page([]));
          }
          const resource = published();
          const spans = resource.otlp.resourceSpans[0].scopeSpans[0].spans;
          const [root] = spans;
          root.attributes = root.attributes.filter((attr) => attr.key === 'gen_ai.operation.name');
          if (outcome === 'unmatched') {
            return json(page([{ ...resource, id: 'other-turn' }]));
          }
          if (polls > 1) {
            if (outcome === 'denied') {
              return apiError(403, 'Export disabled');
            }
            const tool = {
              ...root,
              spanId: 'd'.repeat(16),
              parentSpanId: outcome === 'orphan' ? '9'.repeat(16) : root.spanId,
              attributes: [
                { key: 'gen_ai.operation.name', value: { stringValue: 'execute_tool' } },
                { key: 'gen_ai.tool.name', value: { stringValue: 'lookup' } },
                { key: 'gen_ai.tool.call.arguments', value: { stringValue: '{"order_id":"123"}' } },
              ],
            };
            spans.push(tool);
          }
          return json(page([resource]));
        });

        const pending = provider({
          hostedTrace: {
            includeToolArguments: true,
            timeoutMs: outcome === 'provider deadline' ? 75 : 25,
          },
          timeoutMs: outcome === 'provider deadline' ? 25 : 100,
          pollIntervalMs: 10,
        }).callApi('hi', row, { abortSignal: controller.signal });
        await vi.advanceTimersByTimeAsync(0);
        expect(polls).toBe(1);
        expect(addSpans).not.toHaveBeenCalled();
        if (outcome === 'cancelled') {
          const rejected = expect(pending).rejects.toThrow('stop while partial');
          controller.abort(new Error('stop while partial'));
          await rejected;
        } else {
          await vi.advanceTimersByTimeAsync(24);
          expect(addSpans).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          const result = await pending;
          expect(result).toMatchObject({ output: '42', metadata: { sessionDeleted: true } });
          if (expectPartial) {
            expect(result.metadata?.hostedTrace).toMatchObject({
              status: 'partial',
              includeToolArguments: true,
              toolArgumentsComplete: false,
              spanCount: 2,
              parentSpanId: wrapperId,
            });
            expect(addSpans).toHaveBeenCalledOnce();
            expect(addSpans).toHaveBeenCalledWith(
              localTraceId,
              expect.arrayContaining([
                expect.objectContaining({
                  name: 'execute_tool lookup',
                  attributes: expect.objectContaining({ 'tool.arguments': '{"order_id":"123"}' }),
                }),
              ]),
              { abortSignal: expect.any(AbortSignal), deadline: expect.any(Number) },
            );
          } else {
            expect(result.metadata?.hostedTrace).toMatchObject({ status: 'unavailable' });
          }
        }
        if (!expectPartial) {
          expect(addSpans).not.toHaveBeenCalled();
        }
        expect(calls().at(-1)?.method).toBe('DELETE');
      },
    );

    function publishedWithTool(args?: Record<string, unknown>) {
      const resource = published();
      const spans = resource.otlp.resourceSpans[0].scopeSpans[0].spans;
      const [root] = spans;
      const tool = {
        ...root,
        parentSpanId: root.spanId,
        spanId: 'd'.repeat(16),
        name: 'execute_tool lookup',
        attributes: [
          { key: 'gen_ai.operation.name', value: { stringValue: 'execute_tool' } },
          { key: 'gen_ai.tool.name', value: { stringValue: 'lookup' } },
          ...(args
            ? [{ key: 'gen_ai.tool.call.arguments', value: { stringValue: JSON.stringify(args) } }]
            : []),
        ],
      };
      spans.push(tool);
      return resource;
    }

    it.each([true, { timeoutMs: 1000 }, { includeToolArguments: false }] as const)(
      'stores neither argument alias for metadata-only hosted capture %j',
      async (hostedTrace) => {
        recordWrapper();
        const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
        const resource = publishedWithTool({ order_id: '8163940275' });
        mockApi((path) => (path.endsWith('/traces') ? json(page([resource])) : undefined));
        const result = await provider({ hostedTrace }).callApi('hi', row);
        expect(result.metadata?.hostedTrace).toMatchObject({
          status: 'imported',
          includeToolArguments: false,
        });
        const stored = addSpans.mock.calls[0][1];
        const tool = stored.find((span) => span.name === 'execute_tool lookup');
        expect(tool?.attributes).toMatchObject({ 'gen_ai.tool.name': 'lookup' });
        expect(tool?.attributes).not.toHaveProperty(['tool.arguments']);
        expect(tool?.attributes).not.toHaveProperty(['gen_ai.tool.call.arguments']);
        expect(JSON.stringify(stored)).not.toContain('8163940275');
      },
    );

    it('redacts hosted llm-rubric grader spans using the owning trace policy', async () => {
      const { runAssertions } = await import('../../../src/assertions');
      recordWrapper();
      const store = getTraceStore();
      vi.spyOn(store, 'getTraceMetadata').mockResolvedValue({
        otlpHttpRedactAttributes: ['order_id'],
      });
      const addSpans = vi.spyOn(store, 'addSpans').mockResolvedValue({ stored: true });
      mockApi((path) => {
        if (path.endsWith('/traces')) {
          return json(page([publishedWithTool({ order_id: '8163940275', limit: 3 })]));
        }
        if (path.endsWith('/items')) {
          return json(
            page([
              {
                ...message,
                content: [
                  { type: 'output_text', text: '{"pass":true,"score":1,"reason":"correct"}' },
                ],
              },
            ]),
          );
        }
        return undefined;
      });
      const grader = provider({ hostedTrace: { includeToolArguments: true } });
      const result = await runAssertions({
        provider: { id: () => 'target', callApi: async () => ({ output: '42' }) },
        providerResponse: { output: '42' },
        test: { assert: [{ type: 'llm-rubric', value: 'The answer is 42', provider: grader }] },
        traceId: localTraceId,
      });
      expect(result.pass).toBe(true);
      expect(store.getTraceMetadata).toHaveBeenCalledWith(localTraceId);
      expect(addSpans).toHaveBeenCalledWith(localTraceId, expect.any(Array), expect.any(Object));
      const stored = addSpans.mock.calls[0][1];
      expect(JSON.stringify(stored)).not.toContain('8163940275');
      expect(stored.find((span) => span.name === 'execute_tool lookup')?.attributes).toMatchObject({
        'promptfoo.tool.arguments_redacted': true,
      });
    });

    it.each([undefined, { otlpHttpRedactAttributes: 'customer_id' }])(
      'skips hosted import when the owning trace policy cannot be read (%j)',
      async (metadata) => {
        recordWrapper();
        const store = getTraceStore();
        vi.mocked(store.getTraceMetadata).mockResolvedValue(metadata);
        const addSpans = vi.spyOn(store, 'addSpans');
        const result = await provider({ hostedTrace: true }).callApi('hi', row);
        expect(result).toMatchObject({
          output: '42',
          metadata: { sessionDeleted: true, hostedTrace: { status: 'unavailable' } },
        });
        expect(addSpans).not.toHaveBeenCalled();
        expect(calls().some((request) => request.pathname.endsWith('/traces'))).toBe(false);
      },
    );

    it.each([
      { args: { order_id: '123' }, complete: true },
      { args: { order_id: '123', apiKey: 'private-value' }, complete: false },
      { args: undefined, complete: false },
    ])(
      'marks tool arguments complete only when the import preserves them ($args)',
      async ({ args, complete }) => {
        recordWrapper();
        const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
        const resource = publishedWithTool(args);
        mockApi((path) => (path.endsWith('/traces') ? json(page([resource])) : undefined));
        const result = await provider({ hostedTrace: { includeToolArguments: true } }).callApi(
          'hi',
          row,
        );
        expect(result.metadata?.hostedTrace).toMatchObject({
          status: 'imported',
          spanCount: 2,
          includeToolArguments: true,
          toolArgumentsComplete: complete,
        });
        expect(JSON.stringify(addSpans.mock.calls)).not.toContain('private-value');
      },
    );

    it.each([
      { command: 'head -n42 ledger.csv', complete: false },
      { command: ['tail', '-c42', 'ledger.csv'], complete: false },
      { command: 'head -42 ledger.csv', complete: false },
      { command: 'head -n12 ledger.csv', complete: true },
    ])(
      'checks attached command counts against configured credentials ($command)',
      async ({ command, complete }) => {
        recordWrapper();
        const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
        const args = { command, cwd: '/workspace' };
        mockApi((path) =>
          path.endsWith('/traces') ? json(page([publishedWithTool(args)])) : undefined,
        );

        const result = await provider({
          apiKey: '42',
          hostedTrace: { includeToolArguments: true },
        }).callApi('hi', row);

        expect(result.metadata?.hostedTrace).toMatchObject({
          status: 'imported',
          toolArgumentsComplete: complete,
        });
        const tool = addSpans.mock.calls[0][1].find((span) => span.name === 'execute_tool lookup');
        const expected = JSON.stringify(complete ? args : { cwd: '/workspace' });
        expect(tool?.attributes).toMatchObject({
          'tool.arguments': expected,
          'gen_ai.tool.call.arguments': expected,
        });
      },
    );

    it.each([
      ['violet-bridge', 'unavailable'],
      ['public-ledger.csv', 'imported'],
    ])(
      'checks a native tool identity against configured stdio credentials: %s',
      async (suffix, status) => {
        recordWrapper();
        const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
        const resource = publishedWithTool();
        const tool = resource.otlp.resourceSpans[0].scopeSpans[0].spans[1];
        tool.attributes.find((attr) => attr.key === 'gen_ai.tool.name')!.value.stringValue =
          `lookup_${suffix}`;
        mockApi((path) => (path.endsWith('/traces') ? json(page([resource])) : undefined));
        const result = await provider({
          hostedTrace: true,
          agent: {
            tools: [
              {
                type: 'mcp',
                server_label: 'ledger',
                transport: {
                  type: 'stdio',
                  cwd: '/workspace',
                  command: '/usr/bin/ledger',
                  args: ['--api-key', 'violet-bridge', '--file', 'public-ledger.csv'],
                },
              },
            ],
          },
        }).callApi('hi', row);
        expect(result.output).toBe('42');
        expect(result.metadata?.hostedTrace).toMatchObject({ status });
        const persisted = JSON.stringify(addSpans.mock.calls);
        expect(persisted).not.toContain('violet-bridge');
        if (status === 'imported') {
          expect(persisted).toContain('lookup_public-ledger.csv');
        }
      },
    );

    it('preserves the answer when an opaque authorization scheme hides native identities', async () => {
      recordWrapper();
      const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
      const resource = publishedWithTool();
      const tool = resource.otlp.resourceSpans[0].scopeSpans[0].spans[1];
      tool.attributes.find((attr) => attr.key === 'gen_ai.tool.name')!.value.stringValue =
        'lookup_violet-bridge';
      mockApi((path) => (path.endsWith('/traces') ? json(page([resource])) : undefined));
      const result = await provider({
        hostedTrace: true,
        agent: {
          tools: [
            {
              type: 'mcp',
              server_label: 'ledger',
              transport: {
                type: 'http',
                url: 'https://mcp.example/api',
                authorization: 'Digest username="ledger", response="violet-bridge"',
              },
            },
          ],
        },
      }).callApi('hi', row);
      expect(result.output).toBe('42');
      expect(result.metadata?.hostedTrace).toMatchObject({ status: 'unavailable' });
      expect(addSpans).not.toHaveBeenCalled();
    });

    it('keeps the answer and deletes the session when export is denied', async () => {
      recordWrapper();
      mockApi((path) =>
        path.endsWith('/traces') ? apiError(403, 'sensitive remote detail') : undefined,
      );
      const result = await provider({ hostedTrace: true }).callApi('hi', row);
      expect(result).toMatchObject({
        output: '42',
        metadata: {
          sessionDeleted: true,
          hostedTrace: { status: 'unavailable', reason: expect.stringContaining('403') },
        },
      });
      expect(JSON.stringify(result)).not.toContain('sensitive remote detail');
      expect(calls().filter((request) => request.pathname.endsWith('/traces'))).toHaveLength(1);
    });

    it.each(['deadline', 'cancellation'] as const)(
      'bounds a stalled export on %s and cleans up',
      async (cause) => {
        vi.useFakeTimers();
        recordWrapper();
        const controller = new AbortController();
        const requestStarted = createDeferred<void>();
        vi.mocked(fetchWithRetries).mockImplementation(async (url, options) => {
          const { pathname } = new URL(String(url));
          if (pathname.endsWith('/traces')) {
            const signal = options!.signal!;
            requestStarted.resolve();
            return new Promise<Response>((_, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
          }
          return defaultResponse(pathname, options?.method);
        });
        const pending = provider({ hostedTrace: { timeoutMs: 25 } }).callApi('hi', row, {
          abortSignal: controller.signal,
        });
        await requestStarted.promise;
        if (cause === 'cancellation') {
          const rejected = expect(pending).rejects.toThrow('cancel eval');
          controller.abort(new Error('cancel eval'));
          await rejected;
        } else {
          await vi.advanceTimersByTimeAsync(25);
          await expect(pending).resolves.toMatchObject({
            latencyMs: 0,
            output: '42',
            metadata: {
              sessionDeleted: true,
              hostedTrace: { status: 'unavailable', reason: expect.stringContaining('Timed out') },
            },
          });
        }
        expect(calls().at(-1)?.method).toBe('DELETE');
      },
    );

    it('deletes the session on the hosted deadline while the local policy read is queued', async () => {
      recordWrapper();
      const queued = createDeferred<Record<string, unknown>>();
      vi.mocked(getTraceStore().getTraceMetadata).mockReturnValue(queued.promise);
      const result = await provider({ hostedTrace: { timeoutMs: 25 } }).callApi('hi', row);
      expect(result).toMatchObject({
        output: '42',
        metadata: { sessionDeleted: true, hostedTrace: { status: 'unavailable' } },
      });
      queued.resolve({});
      expect(calls().some((request) => request.pathname.endsWith('/traces'))).toBe(false);
    });

    it.each([true, false])(
      'releases the session on cancellation while the local write is queued (retainSession=%s)',
      async (retainSession) => {
        recordWrapper();
        const controller = new AbortController();
        const started = createDeferred<void>();
        const queued = createDeferred<{ stored: boolean }>();
        vi.spyOn(getTraceStore(), 'addSpans').mockImplementation(() => {
          started.resolve();
          return queued.promise;
        });
        mockApi((path) => (path.endsWith('/traces') ? json(page([published()])) : undefined));
        const pending = provider({ hostedTrace: true, retainSession }).callApi('hi', row, {
          abortSignal: controller.signal,
        });
        await started.promise;
        const deletions = () => calls().filter((request) => request.method === 'DELETE');
        expect(deletions()).toHaveLength(retainSession ? 0 : 1);
        controller.abort(new Error('cancel while storing'));
        await expect(pending).rejects.toThrow('cancel while storing');
        expect(deletions()).toHaveLength(1);
        queued.reject(new Error('late database failure'));
      },
    );

    it.each([
      { budget: 'provider', complete: true, providerMs: 25, hostedMs: 100, expires: 25 },
      { budget: 'hosted', complete: true, providerMs: 100, hostedMs: 25, expires: 25 },
      {
        budget: 'short partial write',
        complete: false,
        providerMs: 25,
        hostedMs: 100,
        expires: 50,
      },
      {
        budget: 'partial write cap',
        complete: false,
        providerMs: 600,
        hostedMs: 400,
        expires: 650,
      },
    ])('bounds a queued local write by the $budget deadline', async (rowBudget) => {
      vi.useFakeTimers();
      recordWrapper();
      const requestStarted = createDeferred<void>();
      const publication = createDeferred<void>();
      const queued = createDeferred<{ stored: boolean }>();
      const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockReturnValue(queued.promise);
      vi.mocked(fetchWithRetries).mockImplementation(async (url, options) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith('/traces')) {
          requestStarted.resolve();
          await publication.promise;
          return json(page([published(rowBudget.complete ? 'complete' : 'partial')]));
        }
        return defaultResponse(path, options?.method);
      });
      const pending = provider({
        timeoutMs: rowBudget.providerMs,
        hostedTrace: { timeoutMs: rowBudget.hostedMs },
      }).callApi('hi', row);
      await requestStarted.promise;
      const publicationDelayMs = 10;
      await vi.advanceTimersByTimeAsync(publicationDelayMs);
      expect(addSpans).not.toHaveBeenCalled();
      publication.resolve();
      await vi.advanceTimersByTimeAsync(rowBudget.expires - publicationDelayMs - 1);
      expect(addSpans).toHaveBeenCalledOnce();
      const signal = addSpans.mock.calls[0][2]?.abortSignal;
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(signal?.aborted).toBe(true);
      await expect(pending).resolves.toMatchObject({
        output: '42',
        metadata: {
          sessionDeleted: true,
          hostedTrace: { status: 'unavailable', reason: 'Timed out storing the hosted trace' },
        },
      });
      expect(calls().filter((request) => request.method === 'DELETE')).toHaveLength(1);
      queued.reject(new Error('late write rejection'));
    });

    it('keeps a successful trace import and flags a late commit receipt', async () => {
      vi.useFakeTimers();
      recordWrapper();
      const deadline = Date.now() + 100;
      vi.spyOn(getTraceStore(), 'addSpans').mockImplementation(async () => {
        vi.setSystemTime(deadline + 1);
        return { stored: true };
      });
      mockApi((path) => (path.endsWith('/traces') ? json(page([published()])) : undefined));
      const result = await provider({ hostedTrace: true, timeoutMs: 100 }).callApi('hi', row);
      expect(result).toMatchObject({
        output: '42',
        metadata: {
          sessionDeleted: true,
          hostedTrace: { status: 'imported', spanCount: 1, storageDeadlineExceeded: true },
        },
      });
    });

    it('reports a local write deadline that expires before the timer callback runs', async () => {
      vi.useFakeTimers();
      recordWrapper();
      const deadline = Date.now() + 100;
      const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockImplementation(async () => {
        vi.setSystemTime(deadline);
        throw new Error('Database locked');
      });
      mockApi((path) => (path.endsWith('/traces') ? json(page([published()])) : undefined));
      const result = await provider({ hostedTrace: true, timeoutMs: 100 }).callApi('hi', row);
      expect(result).toMatchObject({
        output: '42',
        metadata: {
          sessionDeleted: true,
          hostedTrace: { status: 'unavailable', reason: 'Timed out storing the hosted trace' },
        },
      });
      expect(addSpans.mock.calls[0][2]?.deadline).toBe(deadline);
    });

    it('rejects invalid options before creating a session', () => {
      expect(() => provider({ hostedTrace: { timeoutMs: -1 } })).toThrow('hostedTrace.timeoutMs');
      expect(() => provider({ hostedTrace: { includeToolArguments: 'false' as never } })).toThrow(
        'hostedTrace.includeToolArguments',
      );
      expect(fetchWithRetries).not.toHaveBeenCalled();
    });
  });

  it('preserves saved-agent configuration without injecting a default model', async () => {
    const agentProvider = provider({
      agent_id: 'agent_saved',
      agent: { instructions: 'Be concise' },
      environment: { type: 'openai_hosted', network: { access: 'disabled' } },
      vault_ids: ['vault_test'],
      metadata: { purpose: 'eval' },
    });
    expect(agentProvider.id()).toBe('openai:agents-api');
    await agentProvider.callApi('Hello');
    expect(JSON.parse(vi.mocked(fetchWithRetries).mock.calls[0][1]!.body as string)).toMatchObject({
      agent_id: 'agent_saved',
      agent: { instructions: 'Be concise' },
      environment: { type: 'openai_hosted', network: { access: 'disabled' } },
      vault_ids: ['vault_test'],
      metadata: { purpose: 'eval' },
    });
    expect(
      JSON.parse(vi.mocked(fetchWithRetries).mock.calls[0][1]!.body as string).agent,
    ).not.toHaveProperty('model');
  });

  it('uses the model suffix before agent.model and preserves custom IDs', () => {
    const agentProvider = new OpenAiAgentsApiProvider('gpt-5.6', {
      id: 'my-agent',
      config: { agent: { model: 'gpt-6-astra' } },
    });
    expect(agentProvider.id()).toBe('my-agent');
    expect(agentProvider.modelName).toBe('gpt-5.6');
  });

  it('attributes invoke_agent spans to the configured provider and saved agent', async () => {
    vi.mocked(withGenAISpan).mockClear();
    const agentProvider = new OpenAiAgentsApiProvider('', {
      id: 'hosted-agent',
      config: { apiKey: 'test-key', agent_id: 'agent_saved' },
    });
    const result = await agentProvider.callApi('hi');
    const [spanContext, , extractAttributes] = vi.mocked(withGenAISpan).mock.calls[0];
    expect(spanContext).toMatchObject({
      operationName: 'invoke_agent',
      providerId: 'hosted-agent',
      agentId: 'agent_saved',
    });
    expect(extractAttributes?.(result)).toMatchObject({ responseModel: 'gpt-6-astra' });
  });

  it('fails before making requests when credentials are absent', async () => {
    expect(await new OpenAiAgentsApiProvider().callApi('hi')).toMatchObject({
      error: expect.stringContaining('OPENAI_API_KEY'),
    });
    expect(fetchWithRetries).not.toHaveBeenCalled();
  });

  it('accepts a credential header for compatible gateways without an API key', async () => {
    const result = await new OpenAiAgentsApiProvider('', createGatewayHeaderConfig()).callApi('hi');
    expect(result.output).toBe('42');
    const headers = new Headers(vi.mocked(fetchWithRetries).mock.calls[0][1]!.headers);
    expect(headers.get('api-key')).toBe('gateway-credential');
    expect(headers.has('Authorization')).toBe(false);
  });

  it('does not forward an ambient OpenAI key to a gateway with its own credential header', async () => {
    mockProcessEnv({ OPENAI_API_KEY: 'ambient-openai-key' });
    const authorizationHeaders = async (config: { apiBaseUrl?: string; apiKeyEnvar?: string }) => {
      vi.mocked(fetchWithRetries).mockClear();
      await new OpenAiAgentsApiProvider('', {
        config: { headers: { 'api-key': 'gateway-credential' }, ...config },
      }).callApi('hi');
      return vi
        .mocked(fetchWithRetries)
        .mock.calls.map(([, request]) => new Headers(request!.headers).get('Authorization'));
    };

    const gateway = await authorizationHeaders({ apiBaseUrl: 'https://gateway.example/v1' });
    expect(gateway.length).toBeGreaterThan(0);
    expect(gateway.every((value) => value === null)).toBe(true);
    // An explicit key source or the official API still receives the OpenAI key.
    expect(
      await authorizationHeaders({
        apiBaseUrl: 'https://gateway.example/v1',
        apiKeyEnvar: 'OPENAI_API_KEY',
      }),
    ).toContain('Bearer ambient-openai-key');
    expect(await authorizationHeaders({})).toContain('Bearer ambient-openai-key');
  });

  describe('custom header gateways', () => {
    type AgentsConfig = NonNullable<
      NonNullable<ConstructorParameters<typeof OpenAiAgentsApiProvider>[1]>['config']
    >;
    const authorizationsFor = async (config: AgentsConfig) => {
      vi.mocked(fetchWithRetries).mockClear();
      const result = await new OpenAiAgentsApiProvider('', { config }).callApi('hi');
      const authorizations = new Set(
        vi
          .mocked(fetchWithRetries)
          .mock.calls.map(([, request]) => new Headers(request!.headers).get('Authorization')),
      );
      return { result, authorizations };
    };

    beforeEach(() => {
      mockProcessEnv(createGatewayKeyEnvironment());
    });

    // X-Gateway-Auth does not look like a credential name; any custom header may still authenticate.
    it.each(['X-Gateway-Key', 'X-Gateway-Auth'])(
      'does not forward an ambient OpenAI key to a gateway authenticated by %s',
      async (name) => {
        const { result, authorizations } = await authorizationsFor({
          apiBaseUrl: 'https://gateway.example/v1',
          headers: { [name]: 'gateway-custom-value' },
        });
        expect(result.output).toBe('42');
        expect(authorizations).toEqual(new Set([null]));
      },
    );

    it('still sends an explicit apiKeyEnvar key to a custom header gateway', async () => {
      const { authorizations } = await authorizationsFor({
        apiBaseUrl: 'https://gateway.example/v1',
        apiKeyEnvar: 'GATEWAY_OPENAI_KEY',
        headers: { 'X-Gateway-Auth': 'gateway-custom-value' },
      });
      expect(authorizations).toEqual(new Set(['Bearer explicit-gateway-key']));
    });

    it('still sends the ambient key to api.openai.com with a custom header', async () => {
      const { authorizations } = await authorizationsFor({
        headers: { 'X-Request-Source': 'promptfoo-eval' },
      });
      expect(authorizations).toEqual(new Set(['Bearer ambient-openai-key']));
    });

    it('does not treat non-credential headers as gateway authentication', async () => {
      const { authorizations } = await authorizationsFor({
        apiBaseUrl: 'https://gateway.example/v1',
        headers: { Accept: 'application/json', 'OpenAI-Project': 'proj_eval' },
      });
      expect(authorizations).toEqual(new Set(['Bearer ambient-openai-key']));
    });

    it('still requires a key when a gateway has only headers that are not credential-named', async () => {
      mockProcessEnv({ OPENAI_API_KEY: undefined });
      const { result } = await authorizationsFor({
        apiBaseUrl: 'https://gateway.example/v1',
        headers: { 'X-Gateway-Auth': 'gateway-custom-value' },
      });
      expect(result.error).toContain('OPENAI_API_KEY');
      expect(fetchWithRetries).not.toHaveBeenCalled();
    });
  });

  it('defers CLI credential preflight to the call-level gateway check', async () => {
    const gateway = new OpenAiAgentsApiProvider('', {
      config: { apiBaseUrl: 'https://gateway-token-value:@gateway.example/v1' },
    });
    expect(checkProviderApiKeys([gateway])).toEqual(new Map());
    expect((await gateway.callApi('hi')).output).toBe('42');
  });

  it('redacts credentials in MCP stdio arguments while preserving ordinary diagnostic values', async () => {
    const filename = 'ledger.csv';
    const credentials = [
      'violet-bridge',
      'amber-willow',
      'coral-meadow',
      'maple-stream',
      'pine-garden',
      'ruby-blossom',
    ];
    vi.mocked(fetchWithRetries).mockResolvedValueOnce(
      apiError(401, [filename, ...credentials].join(' ')),
    );
    const result = await provider({
      agent: {
        tools: [
          {
            type: 'mcp',
            server_label: 'ledger',
            transport: {
              type: 'stdio',
              command: '/usr/bin/ledger',
              cwd: '/workspace',
              args: [
                '--file',
                filename,
                '--api-key',
                credentials[0],
                `--password=${credentials[1]}`,
                '-H',
                `Authorization: Bearer ${credentials[2]}`,
                `SERVICE_API_KEY=${credentials[3]}`,
                '--header',
                `X-Honeycomb-Team: ${credentials[4]}`,
                '-H',
                `Cookie: auth=${credentials[5]}`,
              ],
            },
          },
        ],
      },
    }).callApi('hi');
    expect(result.error).toContain(filename);
    for (const value of credentials) {
      expect(result.error).not.toContain(value);
    }
  });

  it('redacts tokens and cookie values from configured MCP HTTP credentials', async () => {
    vi.mocked(fetchWithRetries).mockResolvedValueOnce(
      apiError(401, 'ledger.csv violet-bridge amber-willow'),
    );
    const result = await provider({
      agent: {
        tools: [
          {
            type: 'mcp',
            server_label: 'ledger',
            transport: {
              type: 'http',
              url: 'https://mcp.example/api',
              authorization: 'DPoP violet-bridge',
              headers: { Cookie: 'auth="amber-willow"; count=1' },
            },
          },
        ],
      },
    }).callApi('hi');
    expect(result.error).toContain('ledger.csv');
    expect(result.error).not.toMatch(/violet-bridge|amber-willow/);
  });

  it('redacts an echoed MCP path credential', async () => {
    vi.mocked(fetchWithRetries).mockResolvedValueOnce(
      apiError(401, 'Rejected auth-supersecretvalue123'),
    );
    const result = await provider({
      agent: {
        tools: [{ type: 'mcp', server_url: 'https://mcp.example/auth-supersecretvalue123' }],
      },
    }).callApi('hi');
    expect(result.error).toContain('HTTP 401');
    expect(result.error).not.toContain('auth-supersecretvalue123');
  });

  describe('URL-authenticated gateways', () => {
    it.each(['auth/opaquegateway7294', '%61uth/%6Fpaquegateway7294'])(
      'recognizes split path authentication at %s',
      async (credentialPath) => {
        mockProcessEnv({ OPENAI_API_KEY: 'ambient-openai-key' });
        const gateway = new OpenAiAgentsApiProvider('', {
          config: { apiBaseUrl: `https://gateway.example/${credentialPath}/v1` },
        });
        expect((await gateway.callApi('hi')).output).toBe('42');
        for (const [, options] of vi.mocked(fetchWithRetries).mock.calls) {
          expect(new Headers(options?.headers).get('Authorization')).toBeNull();
        }
        vi.mocked(fetchWithRetries).mockResolvedValueOnce(
          apiError(401, 'Rejected opaquegateway7294'),
        );
        expect((await gateway.callApi('hi')).error).not.toContain('opaquegateway7294');
      },
    );

    const queryGatewayUrl = 'https://gateway.example/v1?api-key=gateway-query-secret';
    const userinfoGatewayUrl = 'https://gateway-user:gateway-password@gateway.example/v1';
    const authorizations = () =>
      vi
        .mocked(fetchWithRetries)
        .mock.calls.map(([, request]) => new Headers(request!.headers).get('Authorization'));
    const basic = (userinfo: string) => `Basic ${Buffer.from(userinfo).toString('base64')}`;
    // The fetch helper would Base64-encode URL userinfo while still escaped, so none may reach it.
    const noRequestUrlHasUserinfo = () =>
      vi
        .mocked(fetchWithRetries)
        .mock.calls.every(
          ([url]) => !new URL(String(url)).username && !new URL(String(url)).password,
        );

    it.each([
      {
        source: 'a query parameter',
        config: { apiBaseUrl: queryGatewayUrl },
        processEnv: {},
        authorization: null,
      },
      {
        source: 'a semicolon-separated query parameter',
        config: { apiBaseUrl: 'https://gateway.example/v1?tenant=a;api-key=gateway-query-secret' },
        processEnv: {},
        authorization: null,
      },
      {
        source: 'userinfo',
        config: { apiBaseUrl: userinfoGatewayUrl },
        processEnv: {},
        authorization: basic('gateway-user:gateway-password'),
      },
      {
        source: 'username-only userinfo in apiHost',
        config: { apiHost: 'gateway-token-value@gateway.example' },
        processEnv: {},
        authorization: basic('gateway-token-value:'),
      },
      {
        source: 'an OPENAI_BASE_URL query parameter',
        config: {},
        processEnv: { OPENAI_BASE_URL: 'https://gateway.example/v1?key=gateway-query-secret' },
        authorization: null,
      },
      {
        source: 'OPENAI_API_HOST userinfo',
        config: {},
        processEnv: { OPENAI_API_HOST: 'gateway-user:gateway-password@gateway.example' },
        authorization: basic('gateway-user:gateway-password'),
      },
    ])(
      'never sends an ambient OpenAI key to a gateway authenticated by $source',
      async ({ config, processEnv, authorization }) => {
        mockProcessEnv({ OPENAI_API_KEY: 'ambient-openai-key', ...processEnv });
        const gateway = new OpenAiAgentsApiProvider('', { config });
        expect((await gateway.callApi('hi')).output).toBe('42');
        // A failed turn also exercises cancellation before deletion.
        mockApi((pathname) =>
          pathname.endsWith('/turns')
            ? json(page([{ ...turn, status: 'failed', error: { message: 'stopped' } }]))
            : undefined,
        );
        expect(await gateway.callApi('hi')).toMatchObject({
          error: expect.stringContaining('turn failed: stopped'),
          metadata: { sessionCancelled: true, sessionDeleted: true },
        });
        expect(new Set(calls().map(({ method, pathname }) => `${method} ${pathname}`))).toEqual(
          new Set([
            'POST /v1/agents/sessions',
            'GET /v1/agents/sessions/sess_test/turns',
            'GET /v1/agents/sessions/sess_test',
            'GET /v1/agents/sessions/sess_test/items',
            'POST /v1/agents/sessions/sess_test/events',
            'DELETE /v1/agents/sessions/sess_test',
          ]),
        );
        // Only the gateway's own URL credential is sent, never the ambient key.
        expect(new Set(authorizations())).toEqual(new Set([authorization]));
        expect(noRequestUrlHasUserinfo()).toBe(true);
      },
    );

    it.each([
      { userinfo: 'us%40er:p%40ss%3Aword', decoded: 'us@er:p@ss:word' },
      // A malformed escape is kept as written, as Node's HTTP client does.
      { userinfo: 'gateway-user:bad%zz%40secret', decoded: 'gateway-user:bad%zz%40secret' },
    ])(
      'sends userinfo $userinfo as decoded Basic auth outside the request URL',
      async ({ userinfo, decoded }) => {
        mockProcessEnv({ OPENAI_API_KEY: 'ambient-openai-key' });
        const result = await new OpenAiAgentsApiProvider('', {
          config: { apiBaseUrl: `https://${userinfo}@gateway.example/v1` },
        }).callApi('hi');
        expect(result.output).toBe('42');
        expect(new Set(authorizations())).toEqual(new Set([basic(decoded)]));
        expect(noRequestUrlHasUserinfo()).toBe(true);
      },
    );

    it('accepts a URL credential for a compatible gateway without an API key', async () => {
      const result = await new OpenAiAgentsApiProvider('', {
        config: { apiBaseUrl: queryGatewayUrl },
      }).callApi('hi');
      expect(result.output).toBe('42');
      for (const [url] of vi.mocked(fetchWithRetries).mock.calls) {
        expect(new URL(String(url)).searchParams.get('api-key')).toBe('gateway-query-secret');
      }
      expect(authorizations().every((value) => value === null)).toBe(true);
    });

    it.each([
      {
        description: 'the apiKeyEnvar key to a gateway',
        config: { apiBaseUrl: queryGatewayUrl, apiKeyEnvar: 'GATEWAY_OPENAI_KEY' },
        expected: 'Bearer explicit-gateway-key',
      },
      {
        description: 'an explicit apiKey to a gateway',
        config: { apiBaseUrl: userinfoGatewayUrl, apiKey: 'literal-gateway-key' },
        expected: 'Bearer literal-gateway-key',
      },
      {
        description: 'only the apiKeyEnvar key to a userinfo gateway',
        config: {
          apiBaseUrl: 'https://gateway-user:p%40ss@gateway.example/v1',
          apiKeyEnvar: 'GATEWAY_OPENAI_KEY',
        },
        expected: 'Bearer explicit-gateway-key',
      },
      {
        description: 'the ambient key to the official API',
        config: { apiBaseUrl: 'https://api.openai.com/v1?api-key=unused-query-value' },
        expected: 'Bearer ambient-openai-key',
      },
    ])('sends $description despite URL credentials', async ({ config, expected }) => {
      mockProcessEnv(createGatewayKeyEnvironment());
      await new OpenAiAgentsApiProvider('', { config }).callApi('hi');
      const values = authorizations();
      expect(values.length).toBeGreaterThan(0);
      expect(values.every((value) => value === expected)).toBe(true);
      // Without userinfo in the URL, the fetch helper cannot append a second Basic credential.
      expect(noRequestUrlHasUserinfo()).toBe(true);
    });

    it('lets a configured Authorization header win over keys and URL userinfo', async () => {
      mockProcessEnv(createGatewayKeyEnvironment());
      const result = await new OpenAiAgentsApiProvider('', {
        config: {
          apiBaseUrl: 'https://gateway-user:p%40ss@gateway.example/v1',
          apiKeyEnvar: 'GATEWAY_OPENAI_KEY',
          headers: { Authorization: 'Bearer configured-token' },
        },
      }).callApi('hi');
      expect(result.output).toBe('42');
      expect(new Set(authorizations())).toEqual(new Set(['Bearer configured-token']));
      expect(noRequestUrlHasUserinfo()).toBe(true);
    });

    it('redacts an echoed semicolon-separated query credential', async () => {
      vi.mocked(fetchWithRetries).mockResolvedValueOnce(
        apiError(401, 'Rejected gateway-query-secret'),
      );
      const result = await new OpenAiAgentsApiProvider('', {
        config: { apiBaseUrl: 'https://gateway.example/v1?tenant=a;api-key=gateway-query-secret' },
      }).callApi('hi');
      expect(result.error).toContain('HTTP 401');
      expect(result.error).not.toContain('gateway-query-secret');
    });

    it('redacts an echoed Basic token and decoded userinfo from errors', async () => {
      const decoded = 'gateway-user-name:p@ss:word-value';
      const token = Buffer.from(decoded).toString('base64');
      vi.mocked(fetchWithRetries).mockResolvedValueOnce(
        apiError(401, `Rejected ${token} with password p@ss:word-value for ${decoded}`),
      );
      const result = await new OpenAiAgentsApiProvider('', {
        config: { apiBaseUrl: 'https://gateway-user-name:p%40ss%3Aword-value@gateway.example/v1' },
      }).callApi('hi');
      expect(result.error).toContain('HTTP 401');
      for (const secret of [token, 'p@ss:word-value', decoded]) {
        expect(result.error).not.toContain(secret);
      }
    });
  });

  it('renders nested config once and preserves variable values as literal data', async () => {
    const agentProvider = provider({
      agent: { instructions: 'Follow {{role}}', tools: [{ server_label: '{{tool}}' }] },
      metadata: { purpose: '{{purpose}}' },
    });
    const result = await agentProvider.callApi('hi', {
      vars: { role: '{{ 6 * 7 }}', tool: 'docs', purpose: 'qa' },
      prompt: { raw: 'hi', label: 'test' },
    });
    expect(result.output).toBe('42');
    expect(JSON.parse(vi.mocked(fetchWithRetries).mock.calls[0][1]!.body as string)).toMatchObject({
      agent: { instructions: 'Follow {{ 6 * 7 }}', tools: [{ server_label: 'docs' }] },
      metadata: { purpose: 'qa' },
    });
    expect(agentProvider.config.agent?.instructions).toBe('Follow {{role}}');
  });

  it('sends literal template braces unchanged unless they reference test variables', async () => {
    const setupCommands = [
      { command: "docker inspect -f '{{.State.Running}}' app" },
      { command: `python -c "print(f'{{name}}')"` },
      { command: 'echo "{{"answer": 42}}"' },
    ];
    await provider({
      agent: { instructions: 'Answer as {{role}}' },
      environment: { type: 'openai_hosted', setup_commands: setupCommands },
    }).callApi('hi', { vars: { role: 'a tester' }, prompt: { raw: 'hi', label: 'test' } });
    expect(JSON.parse(vi.mocked(fetchWithRetries).mock.calls[0][1]!.body as string)).toMatchObject({
      agent: { instructions: 'Answer as a tester' },
      environment: { setup_commands: setupCommands },
    });
  });

  it('applies per-prompt config without injecting a default model into a saved agent', async () => {
    const attachedProviderMethod = vi.fn();
    const result = await provider().callApi('hi', {
      vars: { role: 'Be concise', saved: 'agent_prompt' },
      prompt: {
        raw: 'hi',
        label: 'test',
        config: {
          agent_id: '{{saved}}',
          agent: { instructions: '{{role}}' },
          environment: { type: 'openai_hosted' },
          retainSession: true,
          provider: { callApi: attachedProviderMethod },
        },
      },
    });
    expect(result.output).toBe('42');
    expect(JSON.parse(vi.mocked(fetchWithRetries).mock.calls[0][1]!.body as string)).toMatchObject({
      agent_id: 'agent_prompt',
      agent: { instructions: 'Be concise' },
      environment: { type: 'openai_hosted' },
    });
    expect(
      JSON.parse(vi.mocked(fetchWithRetries).mock.calls[0][1]!.body as string).agent,
    ).not.toHaveProperty('model');
    expect(
      vi.mocked(fetchWithRetries).mock.calls.some(([, request]) => request?.method === 'DELETE'),
    ).toBe(false);
    expect(attachedProviderMethod).not.toHaveBeenCalled();
  });

  it.each(['', 'gpt-6-astra'])('preserves model suffix precedence (%s)', async (suffix) => {
    const agentProvider = new OpenAiAgentsApiProvider(suffix, { config: { apiKey: 'test-key' } });
    await agentProvider.callApi('hi', createAgentModelContext());
    expect(
      JSON.parse(vi.mocked(fetchWithRetries).mock.calls[0][1]!.body as string).agent.model,
    ).toBe(suffix || 'gpt-5.6');
  });

  it('allows prompt config to override a configured model without a suffix', async () => {
    await provider({ model: 'gpt-6-astra' }).callApi('hi', createAgentModelContext());

    expect(
      JSON.parse(vi.mocked(fetchWithRetries).mock.calls[0][1]!.body as string).agent.model,
    ).toBe('gpt-5.6');
  });

  it('isolates per-prompt credentials and lifecycle settings across concurrent calls', async () => {
    const agentProvider = provider();
    const results = await Promise.all(
      ['first', 'second'].map((name) =>
        agentProvider.callApi(name, {
          vars: { name },
          prompt: {
            raw: name,
            label: name,
            config: {
              apiKey: '{{name}}-key',
              apiBaseUrl: 'https://{{name}}.example/v1',
              agent: { instructions: '{{name}}' },
              retainSession: name === 'first',
            },
          },
        }),
      ),
    );
    expect(results.every((result) => result.output === '42')).toBe(true);
    for (const [url, request] of vi.mocked(fetchWithRetries).mock.calls) {
      const name = new URL(String(url)).hostname.split('.')[0];
      expect(new Headers(request!.headers).get('Authorization')).toBe(`Bearer ${name}-key`);
      if (request?.method === 'POST') {
        expect(JSON.parse(request.body as string).agent.instructions).toBe(name);
      }
      if (request?.method === 'DELETE') {
        expect(name).toBe('second');
      }
    }
    expect(results[1].metadata?.sessionDeleted).toBe(true);
    expect(agentProvider.config.apiKey).toBe('test-key');
    expect(agentProvider.config.apiBaseUrl).toBeUndefined();
  });

  it('resolves prompt-level keys, key opt-in, and URL credentials from the merged config', async () => {
    mockProcessEnv({ OPENAI_API_KEY: 'ambient-openai-key', PROMPT_OPENAI_KEY: 'prompt-envar-key' });
    const authorizationsFor = async (
      agentProvider: OpenAiAgentsApiProvider,
      config: Record<string, unknown>,
    ) => {
      vi.mocked(fetchWithRetries).mockClear();
      const result = await agentProvider.callApi('hi', {
        vars: {},
        prompt: { raw: 'hi', label: 'test', config },
      });
      expect(result.output).toBe('42');
      return new Set(
        vi
          .mocked(fetchWithRetries)
          .mock.calls.map(([, request]) => new Headers(request!.headers).get('Authorization')),
      );
    };
    const headerGateway = new OpenAiAgentsApiProvider('', createGatewayHeaderConfig());
    expect(await authorizationsFor(headerGateway, {})).toEqual(new Set([null]));
    expect(await authorizationsFor(headerGateway, { apiKeyEnvar: 'PROMPT_OPENAI_KEY' })).toEqual(
      new Set(['Bearer prompt-envar-key']),
    );
    expect(await authorizationsFor(headerGateway, { apiKey: 'prompt-literal-key' })).toEqual(
      new Set(['Bearer prompt-literal-key']),
    );
    // A prompt-level base URL credential identifies a gateway as well.
    expect(
      await authorizationsFor(new OpenAiAgentsApiProvider(), {
        apiBaseUrl: 'https://gateway.example/v1?api-key=prompt-gateway-secret',
      }),
    ).toEqual(new Set([null]));
  });

  it.each([false, true])(
    'does not authenticate with fragment-only endpoint credentials: %s',
    async (ambient) => {
      mockProcessEnv({ OPENAI_API_KEY: ambient ? 'offline-ambient-key' : undefined });
      const result = await new OpenAiAgentsApiProvider('', {
        config: { apiBaseUrl: 'https://gateway.example/v1#access_token=offline-fragment' },
      }).callApi('hi');

      if (!ambient) {
        expect(result.error).toContain('API key');
        expect(fetchWithRetries).not.toHaveBeenCalled();
        return;
      }
      expect(result.output).toBe('42');
      expect(result.metadata?.sessionDeleted).toBe(true);
      for (const [, request] of vi.mocked(fetchWithRetries).mock.calls) {
        expect(new Headers(request!.headers).get('Authorization')).toBe(
          'Bearer offline-ambient-key',
        );
      }
    },
  );

  describe('prompt setting groups', () => {
    const promptContext = (config: Record<string, unknown>) => ({
      vars: {},
      prompt: { raw: 'hi', label: 'test', config },
    });
    const requestAuthorizations = () =>
      new Set(
        vi
          .mocked(fetchWithRetries)
          .mock.calls.map(([, request]) => new Headers(request!.headers).get('Authorization')),
      );

    it.each([
      {
        name: 'a prompt apiBaseUrl replaces a provider apiHost',
        providerConfig: { apiHost: 'provider.example' },
        promptConfig: { apiBaseUrl: 'https://prompt.example/v1' },
      },
      {
        name: 'a prompt apiHost replaces a provider apiBaseUrl',
        providerConfig: { apiBaseUrl: 'https://provider.example/v1' },
        promptConfig: { apiHost: 'prompt.example' },
      },
    ])(
      'sends every request to the prompt endpoint when $name',
      async ({ providerConfig, promptConfig }) => {
        const result = await provider(providerConfig).callApi('hi', promptContext(promptConfig));
        expect(result.output).toBe('42');
        expect(
          new Set(
            vi.mocked(fetchWithRetries).mock.calls.map(([url]) => new URL(String(url)).hostname),
          ),
        ).toEqual(new Set(['prompt.example']));
      },
    );

    it.each([
      {
        name: 'a prompt apiKeyEnvar replaces a provider apiKey',
        providerConfig: { apiKey: 'provider-literal-key' },
        promptConfig: { apiKeyEnvar: 'PROMPT_OPENAI_KEY' },
        authorization: 'Bearer prompt-envar-key',
      },
      {
        name: 'a prompt apiKey replaces a provider apiKeyEnvar',
        providerConfig: { apiKeyEnvar: 'PROVIDER_OPENAI_KEY' },
        promptConfig: { apiKey: 'prompt-literal-key' },
        authorization: 'Bearer prompt-literal-key',
      },
    ])(
      'uses the prompt credential when $name',
      async ({ providerConfig, promptConfig, authorization }) => {
        mockProcessEnv({
          PROMPT_OPENAI_KEY: 'prompt-envar-key',
          PROVIDER_OPENAI_KEY: 'provider-envar-key',
        });
        const agentProvider = new OpenAiAgentsApiProvider('', { config: providerConfig });
        const result = await agentProvider.callApi('hi', promptContext(promptConfig));
        expect(result.output).toBe('42');
        expect(requestAuthorizations()).toEqual(new Set([authorization]));
      },
    );

    describe.each([{ apiBaseUrl: 'https://prompt.example/v1' }, { apiHost: 'prompt.example' }])(
      'endpoint header isolation with %j',
      (endpointConfig) => {
        const createCredentialFailureHandler =
          (phase: string, credential: string) => (pathname: string, method: string) => {
            if (method === 'DELETE') {
              return apiError(400, `Cleanup failed: ${credential}`);
            }
            if (phase === 'creation' && method === 'POST') {
              return apiError(400, `Invalid instructions: ${credential}`);
            }
            if (pathname.endsWith('/turns')) {
              return json(
                page([
                  {
                    ...turn,
                    status: 'failed',
                    error: { message: `Invalid instructions: ${credential}` },
                  },
                ]),
              );
            }
            return undefined;
          };

        const fakeJwt = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJvZmZsaW5lIn0.offline';
        const inheritedHeaders = {
          'X-Goog-Iap-Jwt-Assertion': fakeJwt,
          'X-Custom-Gateway': 'opaque-offline-credential',
          'X-Tenant-Id': 'tenant-a',
          'Content-Type': 'application/json',
          'User-Agent': 'promptfoo-test',
        };

        describe.each([undefined, { Authorization: 'Bearer offline-replacement-key' }])(
          'discarded templates with replacement headers %j',
          (headers) => {
            it.each([
              'Bearer {{ auth.token.trim() }}',
              'Bearer {{ auth.token | trim }}',
              'Bearer {{ (auth.token | load).access_token }}',
            ])('does not require discarded credential inputs: %s', async (authorization) => {
              const result = await provider({
                apiBaseUrl: 'https://gateway.example/v1',
                apiKey: 'offline-replacement-key',
                headers: { Authorization: authorization },
              }).callApi('hi', {
                ...promptContext({ ...endpointConfig, headers }),
                vars: { auth: {} },
              });

              expect(result.output).toBe('42');
              expect(result.metadata?.sessionDeleted).toBe(true);
              expect(requestAuthorizations()).toEqual(new Set(['Bearer offline-replacement-key']));
            });
          },
        );

        describe.each([undefined, {}])('blank inherited headers replaced by %j', (headers) => {
          it.each(['', '   ', '{{ optional }}'])(
            'retains ambient authentication when the old header is absent: %j',
            async (value) => {
              mockProcessEnv({ OPENAI_API_KEY: 'offline-ambient-key' });
              const result = await new OpenAiAgentsApiProvider('', {
                config: {
                  apiBaseUrl: 'https://gateway.example/v1',
                  headers: { 'X-Gateway-Auth': value },
                },
              }).callApi('hi', {
                ...promptContext({ ...endpointConfig, headers }),
                vars: { optional: '' },
              });

              expect(result.output).toBe('42');
              expect(result.metadata?.sessionDeleted).toBe(true);
              expect(requestAuthorizations()).toEqual(new Set(['Bearer offline-ambient-key']));
            },
          );
        });

        it.each([123, false])('normalizes inherited scalar header values: %j', async (value) => {
          const result = await provider({
            apiBaseUrl: 'https://gateway.example/v1',
            headers: {
              'X-Tenant-Id': value,
              'X-Goog-Iap-Jwt-Assertion': value,
            } as unknown as Record<string, string>,
          }).callApi('hi', promptContext(endpointConfig));

          expect(result.output).toBe('42');
          expect(result.metadata?.sessionDeleted).toBe(true);
          for (const [, request] of vi.mocked(fetchWithRetries).mock.calls) {
            const headers = new Headers(request!.headers);
            expect(headers.get('X-Tenant-Id')).toBe(String(value));
            expect(headers.get('X-Goog-Iap-Jwt-Assertion')).toBeNull();
          }
        });

        it('redacts filtered rendered credentials echoed in a validation error', async () => {
          const credential = 'offline-opaque-gateway-credential';
          vi.mocked(fetchWithRetries).mockResolvedValueOnce(
            apiError(400, `Invalid instructions: ${credential}`),
          );
          const result = await provider({
            apiBaseUrl: 'https://gateway.example/v1',
            headers: { 'X-Custom-Gateway': '{{ credential }}' },
            agent: { model: 'gpt-6-astra', instructions: '{{ credential }}' },
          }).callApi('hi', {
            ...promptContext(endpointConfig),
            vars: { credential },
          });

          expect(result.error).toContain('HTTP 400');
          expect(result.error).toContain('Invalid instructions: [REDACTED]');
          expect(result.error).not.toContain(credential);
          const request = vi.mocked(fetchWithRetries).mock.calls[0][1]!;
          expect(new Headers(request.headers).get('X-Custom-Gateway')).toBeNull();
          expect(JSON.parse(request.body as string).agent.instructions).toBe(credential);
        });

        describe.each([
          { name: 'retained key', apiKey: 'test-key', headers: {} },
          {
            name: 'replacement Authorization',
            apiKey: undefined,
            headers: { Authorization: 'Bearer offline-replacement-key' },
          },
          {
            name: 'replacement gateway header',
            apiKey: undefined,
            headers: { 'X-Goog-Iap-Jwt-Assertion': 'offline-replacement-key' },
          },
          {
            name: 'replacement key variable',
            apiKey: undefined,
            apiKeyEnvar: 'REPLACEMENT_KEY',
            headers: {},
          },
        ])('discarded credential redaction with $name', ({ apiKey, apiKeyEnvar, headers }) => {
          it.each(['creation', 'turn'])('redacts %s and cleanup errors', async (phase) => {
            const credential = 'offline-discarded-opaque-credential';
            mockProcessEnv({ REPLACEMENT_KEY: 'offline-replacement-key' });
            mockApi(createCredentialFailureHandler(phase, credential));
            const result = await provider({
              apiBaseUrl: 'https://gateway.example/v1',
              apiKey,
              headers: { Authorization: 'Bearer {{ credential }}' },
              agent: { model: 'gpt-6-astra', instructions: '{{ credential }}' },
            }).callApi('hi', {
              ...promptContext({ ...endpointConfig, apiKeyEnvar, headers, apiKeyRequired: false }),
              vars: { credential },
            });

            expect(result.error).toContain('Invalid instructions: [REDACTED]');
            expect(result.error).not.toContain(credential);
            if (phase === 'turn') {
              expect(result.metadata?.cleanupError).toContain('Cleanup failed: [REDACTED]');
              expect(result.metadata?.cleanupError).not.toContain(credential);
            }
            for (const [url, request] of vi.mocked(fetchWithRetries).mock.calls) {
              expect(new URL(String(url)).hostname).toBe('prompt.example');
              const requestHeaders = new Headers(request!.headers);
              expect(requestHeaders.get('Authorization') ?? '').not.toContain(credential);
              expect(requestHeaders.get('Authorization')).toBe(
                'X-Goog-Iap-Jwt-Assertion' in headers
                  ? null
                  : `Bearer ${apiKey ?? 'offline-replacement-key'}`,
              );
            }
          });
        });

        describe.each([
          'https://gateway.example/v1?api-key=offline-url-credential',
          'https://offline-user:offline-url-credential@gateway.example/v1',
          'https://gateway.example/v1?api-key=offline%2Durl%2Dcredential',
          'https://gateway.example/v1#access_token=offline-url-credential',
          'https://gateway.example/v1#access_token=offline%2Durl%2Dcredential',
        ])('discarded rendered URL header %s', (gatewayUrl) => {
          it.each(['creation', 'turn'])(
            'redacts credential components from %s and cleanup errors',
            async (phase) => {
              const credential = 'offline-url-credential';
              mockApi(createCredentialFailureHandler(phase, credential));
              const result = await provider({
                apiBaseUrl: 'https://gateway.example/v1',
                headers: { 'X-Gateway-Url': '{{ gatewayUrl }}' },
                agent: { model: 'gpt-6-astra', instructions: '{{ credential }}' },
              }).callApi('hi', {
                ...promptContext(endpointConfig),
                vars: { gatewayUrl, credential },
              });

              expect(result.error).toContain('Invalid instructions: [REDACTED]');
              expect(result.error).not.toContain(credential);
              if (phase === 'turn') {
                expect(result.metadata?.cleanupError).toContain('Cleanup failed: [REDACTED]');
                expect(result.metadata?.cleanupError).not.toContain(credential);
              }
              for (const [url, request] of vi.mocked(fetchWithRetries).mock.calls) {
                expect(new URL(String(url)).hostname).toBe('prompt.example');
                expect(new Headers(request!.headers).get('X-Gateway-Url')).toBeNull();
              }
            },
          );
        });

        it('still validates templates in retained non-credential headers', async () => {
          const result = await provider({
            apiBaseUrl: 'https://gateway.example/v1',
            headers: { 'Content-Type': '{{ auth.token | trim }}' },
          }).callApi('hi', { ...promptContext(endpointConfig), vars: { auth: {} } });

          expect(result.error).toContain('TypeError');
          expect(fetchWithRetries).not.toHaveBeenCalled();
        });

        it('does not replace an unrenderable discarded credential with the ambient key', async () => {
          mockProcessEnv({ OPENAI_API_KEY: 'offline-ambient-key' });
          const result = await new OpenAiAgentsApiProvider('', {
            config: {
              apiBaseUrl: 'https://gateway.example/v1',
              apiKeyRequired: false,
              headers: { Authorization: 'Bearer {{ auth.token | trim }}' },
            },
          }).callApi('hi', { ...promptContext(endpointConfig), vars: { auth: {} } });

          expect(result.output).toBe('42');
          expect(result.metadata?.sessionDeleted).toBe(true);
          expect(requestAuthorizations()).toEqual(new Set([null]));
        });

        it.each([false, true])(
          'filters credential values after rendering: %s',
          async (templated) => {
            const agentProvider = provider({
              apiBaseUrl: 'https://gateway.example/v1',
              headers: {
                ...inheritedHeaders,
                'X-Organization-Id': templated ? '{{credential}}' : 'Bearer offline-gateway-key',
              },
            });
            const result = await agentProvider.callApi('hi', {
              ...promptContext(endpointConfig),
              vars: { credential: 'Bearer offline-gateway-key' },
            });

            expect(result.output).toBe('42');
            expect(result.metadata?.sessionDeleted).toBe(true);
            expect(calls().length).toBeGreaterThan(1);
            for (const [url, request] of vi.mocked(fetchWithRetries).mock.calls) {
              expect(new URL(String(url)).hostname).toBe('prompt.example');
              const headers = new Headers(request!.headers);
              expect(headers.get('X-Goog-Iap-Jwt-Assertion')).toBeNull();
              expect(headers.get('X-Custom-Gateway')).toBeNull();
              expect(headers.get('X-Organization-Id')).toBeNull();
              expect(headers.get('X-Tenant-Id')).toBe('tenant-a');
              expect(headers.get('Content-Type')).toBe('application/json');
              expect(headers.get('User-Agent')).toBe('promptfoo-test');
            }

            vi.mocked(fetchWithRetries).mockClear();
            expect((await agentProvider.callApi('hi')).output).toBe('42');
            for (const [url, request] of vi.mocked(fetchWithRetries).mock.calls) {
              expect(new URL(String(url)).hostname).toBe('gateway.example');
              expect(new Headers(request!.headers).get('X-Goog-Iap-Jwt-Assertion')).toBe(fakeJwt);
            }
          },
        );

        describe.each([
          'https://gateway.example/v1?access_token=offline-url-credential',
          ' https://gateway.example/v1?access_token=offline-url-credential ',
          'https://offline-user:offline-url-credential@gateway.example/v1',
          'https://gateway.example/v1#access_token=offline-url-credential',
        ])('credential URL in an allowlisted header %s', (gatewayUrl) => {
          it.each([false, true])(
            'filters inherited values after rendering: %s',
            async (templated) => {
              mockProcessEnv({ OPENAI_API_KEY: 'offline-ambient-key' });
              const agentProvider = new OpenAiAgentsApiProvider('', {
                config: {
                  apiBaseUrl: 'https://gateway.example/v1',
                  apiKeyRequired: false,
                  headers: {
                    'X-Tenant-Id': templated ? '{{ gatewayUrl }}' : gatewayUrl,
                    'X-Organization-Id': 'https://gateway.example/organizations/tenant-a',
                    Accept: 'application/json',
                  },
                },
              });
              const result = await agentProvider.callApi('hi', {
                ...promptContext(endpointConfig),
                vars: { gatewayUrl },
              });

              expect(result.output).toBe('42');
              expect(result.metadata?.sessionDeleted).toBe(true);
              expect(calls().length).toBeGreaterThan(1);
              for (const [url, request] of vi.mocked(fetchWithRetries).mock.calls) {
                expect(new URL(String(url)).hostname).toBe('prompt.example');
                const headers = new Headers(request!.headers);
                expect(headers.get('X-Tenant-Id')).toBeNull();
                expect(headers.get('Authorization')).toBeNull();
                expect(headers.get('X-Organization-Id')).toBe(
                  'https://gateway.example/organizations/tenant-a',
                );
                expect(headers.get('Accept')).toBe('application/json');
              }
            },
          );

          it('preserves explicitly supplied replacement values', async () => {
            const result = await provider({
              apiBaseUrl: 'https://gateway.example/v1',
              headers: { 'X-Tenant-Id': 'https://gateway.example/?token=offline-old-key' },
            }).callApi(
              'hi',
              promptContext({ ...endpointConfig, headers: { 'X-Tenant-Id': gatewayUrl } }),
            );

            expect(result.output).toBe('42');
            expect(result.metadata?.sessionDeleted).toBe(true);
            for (const [, request] of vi.mocked(fetchWithRetries).mock.calls) {
              expect(new Headers(request!.headers).get('X-Tenant-Id')).toBe(gatewayUrl.trim());
            }
          });
        });

        it.each([{}, { 'X-Goog-Iap-Jwt-Assertion': 'explicit-replacement-credential' }])(
          'respects explicitly supplied replacement headers %j',
          async (headers) => {
            const result = await provider({
              apiBaseUrl: 'https://gateway.example/v1',
              headers: inheritedHeaders,
            }).callApi('hi', promptContext({ ...endpointConfig, headers }));

            expect(result.output).toBe('42');
            for (const [, request] of vi.mocked(fetchWithRetries).mock.calls) {
              const requestHeaders = new Headers(request!.headers);
              expect(requestHeaders.get('X-Goog-Iap-Jwt-Assertion')).toBe(
                headers['X-Goog-Iap-Jwt-Assertion'] ?? null,
              );
              expect(requestHeaders.get('X-Custom-Gateway')).toBeNull();
              expect(requestHeaders.get('X-Tenant-Id')).toBeNull();
            }
          },
        );

        it.each([false, true])(
          'isolates headers without an explicit API key: %s',
          async (ambient) => {
            if (ambient) {
              mockProcessEnv({ OPENAI_API_KEY: 'offline-ambient-key' });
            }
            const result = await new OpenAiAgentsApiProvider('', {
              config: {
                apiBaseUrl: 'https://gateway.example/v1',
                apiKeyRequired: false,
                headers: { 'X-Goog-Iap-Jwt-Assertion': fakeJwt },
              },
            }).callApi('hi', promptContext(endpointConfig));

            expect(result.output).toBe('42');
            for (const [, request] of vi.mocked(fetchWithRetries).mock.calls) {
              expect(new Headers(request!.headers).get('X-Goog-Iap-Jwt-Assertion')).toBeNull();
              expect(new Headers(request!.headers).get('Authorization')).toBeNull();
            }
          },
        );

        it.each([{}, { 'Content-Type': 'application/json' }, { Accept: 'application/json' }])(
          'does not substitute ambient credentials for explicit non-credential headers %j',
          async (headers) => {
            mockProcessEnv({ OPENAI_API_KEY: 'offline-ambient-key' });
            const result = await new OpenAiAgentsApiProvider('', {
              config: {
                apiBaseUrl: 'https://gateway.example/v1',
                apiKeyRequired: false,
                headers: { 'X-Goog-Iap-Jwt-Assertion': fakeJwt },
              },
            }).callApi('hi', promptContext({ ...endpointConfig, headers }));

            expect(result.output).toBe('42');
            expect(result.metadata?.sessionDeleted).toBe(true);
            for (const [, request] of vi.mocked(fetchWithRetries).mock.calls) {
              expect(new Headers(request!.headers).get('Authorization')).toBeNull();
              expect(new Headers(request!.headers).get('X-Goog-Iap-Jwt-Assertion')).toBeNull();
            }
          },
        );

        it.each([undefined, {}, { Accept: 'application/json' }])(
          'requires replacement credentials instead of falling back to an ambient key: %j',
          async (headers) => {
            mockProcessEnv({ OPENAI_API_KEY: 'offline-ambient-key' });
            const result = await new OpenAiAgentsApiProvider('', {
              config: {
                apiBaseUrl: 'https://gateway.example/v1',
                headers: { 'X-Goog-Iap-Jwt-Assertion': fakeJwt },
              },
            }).callApi('hi', promptContext({ ...endpointConfig, headers }));

            expect(result.error).toContain('API key');
            expect(fetchWithRetries).not.toHaveBeenCalled();
          },
        );

        it.each([
          { 'X-Goog-Iap-Jwt-Assertion': 'offline-replacement-credential' },
          { 'api-key': 'offline-replacement-credential' },
          { Authorization: 'Bearer offline-replacement-credential' },
        ])('preserves explicitly supplied gateway credentials %j', async (headers) => {
          mockProcessEnv({ OPENAI_API_KEY: 'offline-ambient-key' });
          const result = await new OpenAiAgentsApiProvider('', {
            config: {
              apiBaseUrl: 'https://gateway.example/v1',
              headers: { 'X-Goog-Iap-Jwt-Assertion': fakeJwt },
            },
          }).callApi('hi', promptContext({ ...endpointConfig, headers }));

          expect(result.output).toBe('42');
          for (const [, request] of vi.mocked(fetchWithRetries).mock.calls) {
            const requestHeaders = new Headers(request!.headers);
            for (const [name, value] of Object.entries(headers)) {
              expect(requestHeaders.get(name)).toBe(value);
            }
            expect(requestHeaders.get('Authorization')).toBe(headers.Authorization ?? null);
          }
        });

        it('preserves ambient authentication when only standard headers were inherited', async () => {
          mockProcessEnv({ OPENAI_API_KEY: 'offline-ambient-key' });
          const result = await new OpenAiAgentsApiProvider('', {
            config: {
              apiBaseUrl: 'https://gateway.example/v1',
              headers: { Accept: 'application/json' },
            },
          }).callApi('hi', promptContext({ ...endpointConfig, headers: {} }));

          expect(result.output).toBe('42');
          expect(requestAuthorizations()).toEqual(new Set(['Bearer offline-ambient-key']));
        });

        it.each([{ apiKey: 'offline-replacement-key' }, { apiKeyEnvar: 'REPLACEMENT_KEY' }])(
          'honors an explicitly selected replacement key %j',
          async (credentialConfig) => {
            mockProcessEnv({
              OPENAI_API_KEY: 'offline-ambient-key',
              REPLACEMENT_KEY: 'offline-replacement-key',
            });
            const result = await new OpenAiAgentsApiProvider('', {
              config: {
                apiBaseUrl: 'https://gateway.example/v1',
                headers: { 'X-Goog-Iap-Jwt-Assertion': fakeJwt },
              },
            }).callApi(
              'hi',
              promptContext({ ...endpointConfig, ...credentialConfig, headers: {} }),
            );

            expect(result.output).toBe('42');
            for (const [, request] of vi.mocked(fetchWithRetries).mock.calls) {
              const headers = new Headers(request!.headers);
              expect(headers.get('X-Goog-Iap-Jwt-Assertion')).toBeNull();
              expect(headers.get('Authorization')).toBe('Bearer offline-replacement-key');
            }
          },
        );

        it('keeps inherited credentials out of failure and cleanup requests', async () => {
          mockApi((pathname) =>
            pathname.endsWith('/turns')
              ? json(page([{ ...turn, status: 'failed', error: { message: 'stopped' } }]))
              : undefined,
          );
          const result = await provider({
            apiBaseUrl: 'https://gateway.example/v1',
            headers: inheritedHeaders,
          }).callApi('hi', promptContext(endpointConfig));

          expect(result.error).toContain('turn failed: stopped');
          expect(result.metadata?.sessionDeleted).toBe(true);
          expect(calls().at(-1)?.method).toBe('DELETE');
          for (const [, request] of vi.mocked(fetchWithRetries).mock.calls) {
            expect(new Headers(request!.headers).get('X-Goog-Iap-Jwt-Assertion')).toBeNull();
          }
        });
      },
    );

    it.each([
      { apiBaseUrl: 'https://gateway.example/v1', expectedKey: null },
      { apiHost: 'gateway.example', expectedKey: null },
      { apiBaseUrl: 'https://api.openai.com/v1', expectedKey: 'Bearer offline-ambient-key' },
      { apiHost: 'api.openai.com', expectedKey: 'Bearer offline-ambient-key' },
    ])('preserves ambient-key routing for %j', async ({ expectedKey, ...endpointConfig }) => {
      mockProcessEnv({ OPENAI_API_KEY: 'offline-ambient-key' });
      const result = await new OpenAiAgentsApiProvider('', {
        config: {
          apiBaseUrl: 'https://gateway.example/v1',
          apiKeyRequired: false,
          headers: { 'X-Goog-Iap-Jwt-Assertion': 'fake-gateway-credential' },
        },
      }).callApi('hi', promptContext(endpointConfig));

      expect(result.output).toBe('42');
      for (const [, request] of vi.mocked(fetchWithRetries).mock.calls) {
        expect(new Headers(request!.headers).get('Authorization')).toBe(expectedKey);
        expect(new Headers(request!.headers).get('X-Goog-Iap-Jwt-Assertion')).toBeNull();
      }
    });

    it('redacts both provider and prompt credentials after group overrides', async () => {
      mockProcessEnv({ PROMPT_OPENAI_KEY: 'prompt-envar-key' });
      vi.mocked(fetchWithRetries).mockResolvedValueOnce(
        apiError(
          401,
          'Rejected prompt-envar-key; provider-literal-key and provider-user:provider-pass-value are stale',
        ),
      );
      const agentProvider = new OpenAiAgentsApiProvider('', {
        config: {
          apiKey: 'provider-literal-key',
          apiHost: 'provider-user:provider-pass-value@provider.example',
        },
      });
      const result = await agentProvider.callApi(
        'hi',
        promptContext({
          apiKeyEnvar: 'PROMPT_OPENAI_KEY',
          apiBaseUrl: 'https://prompt.example/v1',
        }),
      );
      expect(result.error).toContain('HTTP 401');
      for (const secret of ['prompt-envar-key', 'provider-literal-key', 'provider-pass-value']) {
        expect(result.error).not.toContain(secret);
      }
      const [url, request] = vi.mocked(fetchWithRetries).mock.calls[0];
      expect(new URL(String(url)).hostname).toBe('prompt.example');
      expect(new Headers(request!.headers).get('Authorization')).toBe('Bearer prompt-envar-key');
    });
  });

  it('redacts a prompt-level key variable when request headers cannot be built', async () => {
    // Header validation errors quote the rejected value, which here includes the API key.
    mockProcessEnv({ PROMPT_OPENAI_KEY: 'prompt!envar!secret\nsecond!line' });
    const result = await new OpenAiAgentsApiProvider().callApi('hi', {
      vars: {},
      prompt: { raw: 'hi', label: 'test', config: { apiKeyEnvar: 'PROMPT_OPENAI_KEY' } },
    });
    expect(result.error).toContain('invalid header value');
    expect(result.error).not.toContain('prompt!envar!secret');
    expect(result.error).not.toContain('second!line');
    expect(fetchWithRetries).not.toHaveBeenCalled();
  });

  it('validates per-prompt lifecycle settings before creating a session', async () => {
    const result = await provider().callApi('hi', {
      vars: {},
      prompt: { raw: 'hi', label: 'test', config: { timeoutMs: 0 } },
    });
    expect(result.error).toContain('timeoutMs must be a positive integer');
    expect(fetchWithRetries).not.toHaveBeenCalled();
  });

  it('honors scoped credentials and case-insensitive header overrides on custom URLs', async () => {
    const agentProvider = new OpenAiAgentsApiProvider('', {
      env: { OPENAI_API_KEY: 'scoped-key', OPENAI_ORGANIZATION: 'scoped-org' },
      config: {
        apiBaseUrl: 'https://gateway.example/v1/?tenant=one',
        headers: { authorization: 'Bearer header-key' },
      },
    });
    await agentProvider.callApi('hi');
    for (const [url, request] of vi.mocked(fetchWithRetries).mock.calls) {
      expect(new URL(String(url)).searchParams.get('tenant')).toBe('one');
      const headers = new Headers(request!.headers);
      expect(headers.get('Authorization')).toBe('Bearer header-key');
      expect(headers.get('OpenAI-Organization')).toBe('scoped-org');
    }
  });

  it.each([0, -1, NaN, Infinity, 1.5, 2_147_483_648])(
    'rejects invalid timeout, poll, and cleanup values: %s',
    (value) => {
      expect(() => provider({ timeoutMs: value })).toThrow('positive integer');
      expect(() => provider({ pollIntervalMs: value })).toThrow('positive integer');
      expect(() => provider({ cleanupTimeoutMs: value })).toThrow('positive integer');
    },
  );

  it.each([-1, NaN, 1.5, 2_147_483_648])('rejects invalid usage wait values: %s', (value) => {
    expect(() => provider({ usageTimeoutMs: value })).toThrow('non-negative integer');
  });

  it('rejects an unsupported environment type', () => {
    expect(() =>
      provider({ environment: { type: 'self_hosted' } as unknown as { type: 'none' } }),
    ).toThrow('environment.type must be "none" or "openai_hosted"');
  });

  it.each([400, 401, 403, 429, 500])(
    'reports HTTP %s as an error with no false output',
    async (status) => {
      vi.mocked(fetchWithRetries).mockResolvedValue(new Response('upstream error', { status }));
      const result = await provider().callApi('hi');
      expect(result.error).toContain(`HTTP ${status}`);
      expect(result.output).toBeUndefined();
      // Session creation is never replayed, even after a transient server error.
      expect(fetchWithRetries).toHaveBeenCalledTimes(1);
    },
  );

  const invalidIds = [undefined, null, '', ' ', '.', '..'];

  it.each(invalidIds)('rejects session ID %j without attempting cleanup', async (id) => {
    vi.mocked(fetchWithRetries).mockResolvedValueOnce(json({ id, status: 'idle' }));
    const result = await provider().callApi('hi');
    expect(result.error).toBe('Agents API did not return a session ID');
    expect(fetchWithRetries).toHaveBeenCalledTimes(1);
  });

  it.each(invalidIds)(
    'rejects a completed root turn with invalid ID %j before reading its messages',
    async (id) => {
      mockApi((pathname) => {
        if (pathname.endsWith('/turns')) {
          return json(page([{ ...turn, id }]));
        }
        return pathname.endsWith('/items') ? json(page([{ ...message, turn_id: id }])) : undefined;
      });
      const result = await provider({ retainSession: true }).callApi('hi');
      expect(result.error).toMatch(/turn ID/i);
      expect(result.output).toBeUndefined();
      expect(result.metadata).toMatchObject({ sessionCancelled: true, sessionDeleted: true });
      expect(calls().some(({ pathname }) => pathname.endsWith('/items'))).toBe(false);
    },
  );

  it('reports an invalid list response', async () => {
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json({ data: null }));
    expect(await provider().callApi('hi')).toMatchObject({
      error: 'Agents API returned an invalid list response',
      metadata: { sessionDeleted: true },
    });
  });

  it('rejects a failed session refreshed after its root turn completes', async () => {
    mockApi((pathname, method) =>
      method === 'GET' && pathname.endsWith('/sess_test')
        ? json({ ...session, status: 'failed', error: 'late failure' })
        : undefined,
    );
    const result = await provider().callApi('hi');
    expect(result.error).toBe('Agents API session failed: late failure');
    expect(result.output).toBeUndefined();
  });

  it('waits through initial idle and completed subagent turns until the root finishes', async () => {
    vi.useFakeTimers();
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([])))
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([{ ...turn, subagent_id: 'child' }])))
      .mockResolvedValueOnce(json(session));
    const pending = provider().callApi('hi');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await pending).toMatchObject({ output: '42' });
    expect(
      vi.mocked(fetchWithRetries).mock.calls.filter(([url]) => String(url).includes('/turns?')),
    ).toHaveLength(3);
  });

  it.each(['failed', 'cancelled'])('does not treat a %s root turn as success', async (status) => {
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([{ ...turn, status, error: { message: 'task stopped' } }])));
    const result = await provider().callApi('hi');
    expect(result.error).toContain(`turn ${status}: task stopped`);
    expect(result.output).toBeUndefined();
    expect(result.metadata).toMatchObject({ sessionCancelled: true, sessionDeleted: true });
  });

  it('reports required client actions and removes the waiting session', async () => {
    vi.mocked(fetchWithRetries).mockResolvedValueOnce(
      json({
        ...session,
        status: 'requires_action',
        required_actions: [{ type: 'function_call' }],
      }),
    );
    const result = await provider().callApi('hi');
    expect(result.error).toContain('requires client-side actions (function_call)');
    expect(result.metadata).toMatchObject({ sessionCancelled: true, sessionDeleted: true });
  });

  it('cancels unfinished work and retries deletion until the session is idle', async () => {
    vi.useFakeTimers();
    let deletions = 0;
    mockApi((pathname, method) => {
      if (method === 'DELETE') {
        deletions++;
        return deletions < 3
          ? apiError(
              409,
              'session must be durably idle or failed without required actions before deletion',
            )
          : undefined;
      }
      if (pathname.endsWith('/events')) {
        return new Response(null, { status: 202 });
      }
      return method === 'POST'
        ? json({
            ...session,
            status: 'requires_action',
            required_actions: [{ type: 'function_call' }],
          })
        : undefined;
    });
    const pending = provider().callApi('hi');
    await vi.advanceTimersByTimeAsync(3_000);
    const result = await pending;
    expect(result.error).toContain('requires client-side actions (function_call)');
    expect(result.metadata).toMatchObject({ sessionCancelled: true, sessionDeleted: true });
    expect(deletions).toBe(3);
    const requests = calls();
    const cancel = requests.findIndex((request) => request.pathname.endsWith('/events'));
    expect(JSON.parse(requests[cancel].options!.body as string)).toEqual({
      events: [{ type: 'agent.session.input.cancel' }],
    });
    expect(requests.findIndex((request) => request.method === 'DELETE')).toBeGreaterThan(cancel);
  });

  it('still deletes a session when the API rejects cancellation', async () => {
    mockApi((pathname) => {
      if (pathname.endsWith('/events')) {
        return apiError(400, 'no active turn to cancel');
      }
      return pathname.endsWith('/turns')
        ? json(page([{ ...turn, status: 'failed', error: { message: 'stopped' } }]))
        : undefined;
    });
    const result = await provider().callApi('hi');
    expect(result.error).toContain('turn failed: stopped');
    expect(result.metadata).toMatchObject({ sessionDeleted: true });
    expect(result.metadata).not.toHaveProperty('sessionCancelled');
  });

  it('reports a redacted cleanup timeout and skips cancellation after success', async () => {
    vi.useFakeTimers();
    mockApi((_pathname, method) =>
      method === 'DELETE' ? apiError(409, 'session busy for test-key') : undefined,
    );
    const pending = provider({ cleanupTimeoutMs: 3_000 }).callApi('hi');
    await vi.advanceTimersByTimeAsync(3_000);
    const result = await pending;
    expect(result.output).toBe('42');
    expect(result.error).toBeUndefined();
    expect(result.metadata).toMatchObject({
      sessionDeleted: false,
      cleanupError: expect.stringContaining('cleanup timed out after 3000ms'),
    });
    expect(result.metadata?.cleanupError).toContain('HTTP 409');
    expect(result.metadata?.cleanupError).not.toContain('test-key');
    expect(result.metadata).not.toHaveProperty('sessionCancelled');
    expect(calls().some((request) => request.pathname.endsWith('/events'))).toBe(false);
  });

  it('paginates turns and output, excluding commentary and other turns', async () => {
    const commentary = {
      ...message,
      id: 'commentary',
      phase: 'commentary',
      content: [{ type: 'output_text', text: 'Thinking' }],
    };
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(
        json(page([{ ...turn, id: 'child_turn', subagent_id: 'child' }], true, 'child_turn')),
      )
      .mockResolvedValueOnce(json(page([turn])))
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(
        json(page([commentary, { ...message, turn_id: 'old_turn' }], true, 'item/one')),
      )
      .mockResolvedValueOnce(json(page([message])));
    expect(await provider().callApi('hi')).toMatchObject({ output: '42' });
    const urls = vi.mocked(fetchWithRetries).mock.calls.map(([url]) => String(url));
    expect(urls.some((url) => url.includes('after=child_turn'))).toBe(true);
    expect(urls.some((url) => url.includes('after=item%2Fone'))).toBe(true);
  });

  it('rejects looping pagination instead of silently truncating the result', async () => {
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([], true, 'same')))
      .mockResolvedValueOnce(json(page([], true, 'same')));
    expect(await provider().callApi('hi')).toMatchObject({
      error: expect.stringContaining('pagination cursor'),
    });
  });

  it('does not spend the retained-item budget again on unchanged polling snapshots', async () => {
    vi.useFakeTimers();
    let polls = 0;
    mockApi((pathname) => {
      if (pathname.endsWith('/turns')) {
        polls++;
        return json(
          page([
            { ...turn, status: polls >= 101 ? 'completed' : 'in_progress' },
            ...Array.from({ length: 100 }, (_, i) => ({
              ...turn,
              id: `child-turn-${i}`,
              subagent_id: `child-${i}`,
            })),
          ]),
        );
      }
      return undefined;
    });
    const pending = provider({ pollIntervalMs: 10 }).callApi('hi');
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await pending;

    expect(result.error).toBeUndefined();
    expect(result.output).toBe('42');
    expect(polls).toBe(101);
  });

  it.each(['items', 'requests'])(
    'shares the %s pagination budget across subagents and calls',
    async (limit) => {
      let listRequests = 0;
      let childLists = 0;
      mockApi((pathname, method) => {
        if (method !== 'GET') {
          return undefined;
        }
        if (/\/(?:turns|items|subagents)$/.test(pathname)) {
          listRequests++;
        }
        if (pathname.endsWith('/sess_test/items')) {
          return json(page([message, { id: 'create', type: 'create_subagent_call' }]));
        }
        if (pathname.endsWith('/subagents')) {
          return json(
            page(
              Array.from({ length: limit === 'items' ? 3 : 1_100 }, (_, i) => ({
                id: 'child_' + i,
              })),
            ),
          );
        }
        if (/\/subagents\/child_\d+\/(?:items|turns)$/.test(pathname)) {
          childLists++;
          return json(
            page(
              limit === 'items'
                ? Array.from({ length: 6_000 }, () => ({
                    id: 'tool',
                    type: 'command_execution',
                    usage,
                  }))
                : [],
            ),
          );
        }
        return undefined;
      });
      const agent = provider();
      for (let call = 0; call < 2; call++) {
        listRequests = 0;
        childLists = 0;
        const result = await agent.callApi('hi');
        expect(result.output).toBe('42');
        expect(result.metadata).toMatchObject({
          subagentToolCallsUnavailable: true,
          usageMayExcludeSubagents: true,
          sessionDeleted: true,
        });
        if (limit === 'items') {
          expect(childLists).toBe(3);
        } else {
          expect(listRequests).toBe(1_000);
        }
      }
    },
  );

  it('recognizes an opaque function key under an ordinary query name', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'ambient-openai-key');
    const secret = 'FunctionKey0123456789'.repeat(4);
    const agent = provider({
      apiKey: undefined,
      apiBaseUrl: `https://gateway.example/v1?code=${secret}`,
    });
    expect((await agent.callApi('hi')).output).toBe('42');
    expect(
      calls().every(({ options }) => !new Headers(options?.headers).has('Authorization')),
    ).toBe(true);

    vi.mocked(fetchWithRetries).mockResolvedValue(apiError(401, `Rejected ${secret}`));
    const result = await agent.callApi('hi');
    expect(result.error).toContain('Rejected [REDACTED]');
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it.each([
    'https://[bad]/auth-supersecretvalue123',
    'https://[bad]/?key=s3cr3t',
    'https://user:gateway-pass@[bad]/',
  ])('redacts credentials from malformed gateway URL errors: %s', async (apiBaseUrl) => {
    vi.mocked(fetchWithRetries).mockRejectedValue(new TypeError('Invalid URL ' + apiBaseUrl));
    const result = await provider({ apiBaseUrl }).callApi('hi');
    expect(result.error).not.toContain(apiBaseUrl);
  });

  it('redacts the decoded parts of a configured Basic authorization header', async () => {
    const username = 'gateway-user-name';
    const password = 'gateway-password-value';
    const encoded = Buffer.from(`${username}:${password}`).toString('base64');
    vi.mocked(fetchWithRetries).mockResolvedValue(
      apiError(401, `Rejected ${username}:${password}, user ${username}, password ${password}`),
    );
    const result = await provider({ headers: { Authorization: `Basic ${encoded}` } }).callApi('hi');

    expect(result.error).toContain('Rejected [REDACTED], user [REDACTED], password [REDACTED]');
    for (const credential of [username, password, encoded]) {
      expect(JSON.stringify(result)).not.toContain(credential);
    }
  });

  it.each(['/auth/proxy/v1', '/token/count/v1'])(
    'preserves ambient authentication for a non-credential route %s',
    async (pathname) => {
      vi.stubEnv('OPENAI_API_KEY', 'ambient-key');
      await provider({
        apiKey: undefined,
        apiBaseUrl: 'https://gateway.example' + pathname,
      }).callApi('hi');
      expect(new Headers(calls()[0].options?.headers).get('Authorization')).toBe(
        'Bearer ambient-key',
      );
    },
  );

  it('bounds pagination with unique cursors', async () => {
    let pages = 0;
    mockApi((pathname) => {
      if (pathname.endsWith('/turns')) {
        pages++;
        return json(pages <= 101 ? page([], true, `cursor-${pages}`) : page([turn]));
      }
      return undefined;
    });
    expect(await provider().callApi('hi')).toMatchObject({
      error: expect.stringContaining('pagination limit'),
      metadata: { sessionDeleted: true },
    });
    expect(pages).toBe(100);
  });

  it('bounds response items before accumulating a page', async () => {
    mockApi((pathname) =>
      pathname.endsWith('/turns')
        ? json(page(Array.from({ length: 10_001 }, () => turn)))
        : undefined,
    );
    expect(await provider().callApi('hi')).toMatchObject({
      error: expect.stringContaining('pagination limit'),
      metadata: { sessionDeleted: true },
    });
  });

  it('bounds retained bytes across paginated lists', async () => {
    const payload = 'x'.repeat(9 * 1024 * 1024);
    let pages = 0;
    mockApi((pathname) => {
      if (pathname.endsWith('/turns')) {
        pages++;
        return json(page([{ id: payload }], pages === 1, 'next'));
      }
      return undefined;
    });
    expect(await provider().callApi('hi')).toMatchObject({
      error: expect.stringContaining('pagination limit'),
    });
  });

  it('rejects a completed turn with only commentary', async () => {
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([turn])))
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([{ ...message, phase: 'commentary' }])));
    expect(await provider().callApi('hi')).toMatchObject({
      error: expect.stringContaining('without a final assistant answer'),
    });
  });

  it('reports tool failures as metadata without confusing them with the final answer', async () => {
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([turn])))
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(
        json(
          page([
            { id: 'cmd', type: 'command_execution', status: 'failed', turn_id: turn.id },
            message,
          ]),
        ),
      );
    const result = await provider().callApi('hi');
    expect(result.output).toBe('42');
    expect(result.metadata?.toolCalls).toEqual([
      { id: 'cmd', type: 'command_execution', status: 'failed', turnId: turn.id },
    ]);
  });

  it('excludes assistant, inter-agent, and reasoning messages from tool summaries', async () => {
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([turn])))
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(
        json(
          page([
            { id: 'rs_root', type: 'reasoning', status: 'completed', turn_id: turn.id },
            {
              id: 'amsg_child',
              type: 'agent_message',
              turn_id: turn.id,
              sender_agent_id: 'agent_child',
              recipient_agent_id: 'agent_root',
              content: 'child result',
            },
            { id: 'cmd', type: 'command_execution', status: 'completed', turn_id: turn.id },
            message,
          ]),
        ),
      );
    const result = await provider().callApi('hi');
    expect(result.output).toBe('42');
    expect(result.metadata?.toolCalls).toEqual([
      { id: 'cmd', type: 'command_execution', status: 'completed', turnId: turn.id },
    ]);
    // Single-agent sessions do not read subagent histories.
    expect(calls().some((request) => request.pathname.includes('/subagents'))).toBe(false);
  });

  describe('subagent tool calls', () => {
    // Shapes follow a live multi-agent session: session items hold only the root agent's work,
    // while GET /subagents and GET /subagents/{id}/items hold each subagent's own history.
    const subagentId = 'subagent_8f32a092efbe64b1';
    const subagentTurnId = 'turn_eed94c155401f4c7';
    const createCall = {
      type: 'create_subagent_call',
      id: 'call_create',
      turn_id: turn.id,
      status: 'completed',
      agent_id: 'agent_root',
      model: 'gpt-6-astra',
    };
    const rootItems = [
      {
        type: 'message',
        id: 'msg_user',
        turn_id: turn.id,
        role: 'user',
        content: [{ type: 'input_text', text: 'hi' }],
        status: 'completed',
        phase: null,
      },
      createCall,
      {
        type: 'agent_message',
        id: 'amsg_to_child',
        turn_id: turn.id,
        sender_agent_id: 'agent_root',
        recipient_agent_id: subagentId,
        content: [{ type: 'output_text', text: 'Run the command' }],
      },
      {
        type: 'wait_for_subagents_call',
        id: 'call_wait',
        turn_id: turn.id,
        status: 'completed',
        sender_agent_id: 'agent_root',
        recipient_agent_ids: [subagentId],
      },
      {
        type: 'agent_message',
        id: 'amsg_from_child',
        turn_id: turn.id,
        sender_agent_id: subagentId,
        recipient_agent_id: 'agent_root',
        content: [{ type: 'output_text', text: '99' }],
      },
      message,
    ];
    const subagentMessage = (id: string, role: string, phase: string | null, text: string) => ({
      type: 'message',
      id,
      turn_id: subagentTurnId,
      role,
      content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
      status: 'completed',
      phase,
    });
    const subagentPages = [
      page(
        [
          subagentMessage('msg_child_task', 'user', null, 'Run the command'),
          {
            type: 'reasoning',
            id: 'rs_child',
            turn_id: subagentTurnId,
            summary: [],
            status: 'completed',
          },
          {
            type: 'mcp_call',
            id: 'call_mcp',
            turn_id: subagentTurnId,
            server_label: 'codex',
            name: 'list_mcp_resources',
            arguments: '{}',
            status: 'completed',
            output: '{}',
            error: null,
          },
        ],
        true,
        'call_mcp',
      ),
      page([
        { type: 'command_execution', id: 'call_cmd', turn_id: subagentTurnId, status: 'failed' },
        subagentMessage('msg_child_answer', 'assistant', 'final_answer', '99'),
      ]),
    ];
    const rootItemsRoute = (pathname: string) =>
      pathname.endsWith('/sess_test/items') ? json(page([createCall, message])) : undefined;

    it('reports subagent tool calls from subagent histories without scoring subagent messages', async () => {
      vi.mocked(fetchWithRetries).mockImplementation(async (url, options) => {
        const { pathname, searchParams } = new URL(String(url));
        if (pathname.endsWith('/sess_test/items')) {
          return json(page(rootItems));
        }
        if (pathname.endsWith('/sess_test/subagents')) {
          return json(
            page([
              {
                id: subagentId,
                object: 'agent.session.subagent',
                session_id: session.id,
                name: 'Chandrasekhar',
                parent_agent_id: 'agent_root',
                status: 'active',
                opened_at: 1,
                closed_at: null,
              },
            ]),
          );
        }
        if (pathname.endsWith(`/subagents/${subagentId}/items`)) {
          return json(subagentPages[searchParams.get('after') === 'call_mcp' ? 1 : 0]);
        }
        return defaultResponse(pathname, options?.method);
      });
      const result = await provider().callApi('hi');
      expect(result.output).toBe('42');
      expect(result.metadata).toMatchObject({ turnId: turn.id, sessionDeleted: true });
      expect(result.metadata).not.toHaveProperty('subagentToolCallsUnavailable');
      expect(result.metadata?.toolCalls).toEqual([
        { id: 'call_create', type: 'create_subagent_call', status: 'completed', turnId: turn.id },
        { id: 'call_wait', type: 'wait_for_subagents_call', status: 'completed', turnId: turn.id },
        {
          id: 'call_mcp',
          type: 'mcp_call',
          name: 'list_mcp_resources',
          status: 'completed',
          turnId: subagentTurnId,
        },
        { id: 'call_cmd', type: 'command_execution', status: 'failed', turnId: subagentTurnId },
      ]);
      // Observed subagents still leave aggregate usage unpriced.
      expect(result.cost).toBeUndefined();
      expect(
        vi
          .mocked(fetchWithRetries)
          .mock.calls.filter(([url]) => String(url).includes(`/subagents/${subagentId}/items`))
          .map(([url]) => new URL(String(url)).searchParams.get('after')),
      ).toEqual([null, 'call_mcp']);
    });

    it.each(invalidIds)('does not request history or usage for subagent ID %j', async (id) => {
      mockApi((pathname) =>
        pathname.endsWith('/subagents') ? json(page([{ id }])) : rootItemsRoute(pathname),
      );
      const result = await provider().callApi('hi');
      expect(result.output).toBe('42');
      expect(result.metadata).toMatchObject({
        subagentToolCallsUnavailable: true,
        usageMayExcludeSubagents: true,
        sessionDeleted: true,
      });
      // A '..' segment would fetch the root's history or turns again.
      expect(calls().filter(({ pathname }) => /\/(items|turns)$/.test(pathname))).toHaveLength(2);
    });

    it('keeps the answer and flags subagent tool calls it cannot read', async () => {
      mockApi(
        (pathname) =>
          rootItemsRoute(pathname) ??
          (pathname.endsWith('/subagents') ? apiError(403, 'missing api.agents.read') : undefined),
      );
      const result = await provider().callApi('hi');
      expect(result.output).toBe('42');
      expect(result.error).toBeUndefined();
      expect(result.metadata).toMatchObject({
        subagentToolCallsUnavailable: true,
        sessionDeleted: true,
        toolCalls: [
          { id: 'call_create', type: 'create_subagent_call', status: 'completed', turnId: turn.id },
        ],
      });
    });

    it('propagates eval cancellation while reading subagent tool calls', async () => {
      const controller = new AbortController();
      mockApi((pathname) => {
        if (pathname.endsWith('/subagents')) {
          controller.abort(new Error('cancel eval'));
          return apiError(403, 'cancelled');
        }
        return rootItemsRoute(pathname);
      });
      await expect(
        provider().callApi('hi', undefined, { abortSignal: controller.signal }),
      ).rejects.toThrow('cancel eval');
      expect(calls().at(-1)?.method).toBe('DELETE');
    });
  });

  it('retains successful sessions only when requested and never caches executions', async () => {
    const agentProvider = provider({ retainSession: true });
    expect((await agentProvider.callApi('hi')).cached).toBe(false);
    expect((await agentProvider.callApi('hi')).cached).toBe(false);
    const calls = vi.mocked(fetchWithRetries).mock.calls;
    expect(calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(2);
    expect(calls.some(([, options]) => options?.method === 'DELETE')).toBe(false);
  });

  it('preserves the eval result and reports cleanup failures', async () => {
    mockApi((_pathname, method) =>
      method === 'DELETE' ? apiError(403, 'missing api.agents.write') : undefined,
    );
    const result = await provider().callApi('hi');
    expect(result).toMatchObject({
      output: '42',
      metadata: {
        sessionDeleted: false,
        cleanupError: expect.stringContaining('HTTP 403'),
      },
    });
    expect(result.metadata?.cleanupError).toContain('missing api.agents.write');
  });

  it('retries a transient deletion failure', async () => {
    vi.useFakeTimers();
    let deletions = 0;
    mockApi((_pathname, method) => {
      if (method !== 'DELETE') {
        return undefined;
      }
      deletions++;
      return deletions === 1 ? new Response(null, { status: 503 }) : undefined;
    });
    const pending = provider().callApi('hi');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pending).toMatchObject({ output: '42', metadata: { sessionDeleted: true } });
    expect(deletions).toBe(2);
  });

  it('retries reads and idempotent cleanup, but never session creation', async () => {
    await provider({ maxRetries: 3 }).callApi('hi');
    for (const [, request, , retries] of vi.mocked(fetchWithRetries).mock.calls) {
      expect(retries).toBe(request?.method === 'POST' ? 0 : 3);
    }
  });

  it('retries transient status reads before failing the run', async () => {
    vi.useFakeTimers();
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    const pending = provider().callApi('hi');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await pending).toMatchObject({ output: '42', metadata: { sessionDeleted: true } });
    expect(calls().filter((request) => request.pathname.endsWith('/turns'))).toHaveLength(3);
  });

  it('fails after exhausting transient read retries', async () => {
    vi.useFakeTimers();
    mockApi((_pathname, method) =>
      method === 'GET' ? new Response(null, { status: 503 }) : undefined,
    );
    const pending = provider({ maxRetries: 1 }).callApi('hi');
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await pending;
    expect(result.error).toContain('HTTP 503');
    expect(result.metadata).toMatchObject({ sessionDeleted: true });
    expect(calls().filter((request) => request.pathname.endsWith('/turns'))).toHaveLength(2);
  });

  it('treats an already deleted session as successful cleanup', async () => {
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([turn])))
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([message])))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await provider().callApi('hi')).toMatchObject({
      output: '42',
      metadata: { sessionDeleted: true },
    });
  });

  it('preserves a completed empty text answer', async () => {
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([turn])))
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(
        json(page([{ ...message, content: [{ type: 'output_text', text: '' }] }])),
      );
    const result = await provider().callApi('hi');
    expect(result.output).toBe('');
    expect(result.error).toBeUndefined();
  });

  it('rejects a final message with no text value', async () => {
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([turn])))
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([{ ...message, content: [{ type: 'output_text' }] }])));
    expect(await provider().callApi('hi')).toMatchObject({
      error: expect.stringContaining('without a final assistant answer'),
    });
  });

  it('bounds polling with the overall timeout and cleans up', async () => {
    vi.useFakeTimers();
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([])));
    const pending = provider({ timeoutMs: 100, pollIntervalMs: 1_000 }).callApi('hi');
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({
      error: 'Agents API request timed out after 100ms',
      metadata: { sessionCancelled: true, sessionDeleted: true },
    });
  });

  it('waits before polling a completed turn with a non-idle session', async () => {
    vi.useFakeTimers();
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([turn])))
      .mockResolvedValueOnce(json({ ...session, status: 'in_progress' }));
    const pending = provider({ pollIntervalMs: 1_000 }).callApi('hi');
    await vi.advanceTimersByTimeAsync(999);
    expect(vi.mocked(fetchWithRetries)).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).output).toBe('42');
  });

  it('propagates cancellation but uses an independent signal for cleanup', async () => {
    vi.useFakeTimers();
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([])));
    const controller = new AbortController();
    const pending = provider().callApi('hi', undefined, { abortSignal: controller.signal });
    const rejected = expect(pending).rejects.toThrow('cancel eval');
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new Error('cancel eval'));
    await rejected;
    const [cancel, deletion] = calls().slice(-2);
    expect(cancel.pathname).toMatch(/\/events$/);
    expect(deletion.method).toBe('DELETE');
    expect(cancel.options?.signal?.aborted).toBe(false);
    expect(deletion.options?.signal?.aborted).toBe(false);
  });

  it('honors eval cancellation that arrives while cleanup retries deletion', async () => {
    vi.useFakeTimers();
    const deletionStarted = createDeferred<void>();
    let deletions = 0;
    mockApi((_pathname, method) => {
      if (method !== 'DELETE') {
        return undefined;
      }
      deletions++;
      deletionStarted.resolve();
      return deletions < 3 ? apiError(409, 'session must be durably idle') : undefined;
    });
    const controller = new AbortController();
    const pending = provider().callApi('hi', undefined, { abortSignal: controller.signal });
    const rejected = expect(pending).rejects.toThrow('cancel eval');
    await deletionStarted.promise;
    controller.abort(new Error('cancel eval'));
    await vi.advanceTimersByTimeAsync(5_000);
    await rejected;
    // The session is still released even though the caller cancelled mid-cleanup.
    expect(deletions).toBe(3);
  });

  it('does not create a session after cancellation', async () => {
    await expect(
      provider().callApi('hi', undefined, { abortSignal: AbortSignal.abort() }),
    ).rejects.toThrow();
    expect(fetchWithRetries).not.toHaveBeenCalled();
  });

  it('waits for final session usage before deleting the session', async () => {
    vi.useFakeTimers();
    const sessionUsage = { ...usage, input_tokens: 110, total_tokens: 130 };
    let sessionReads = 0;
    mockApi((pathname, method) => {
      if (pathname.endsWith('/turns')) {
        return json(page([{ ...turn, usage: null }]));
      }
      if (pathname.endsWith('/sess_test') && method === 'GET') {
        sessionReads++;
        return json({ ...session, usage: sessionReads >= 3 ? sessionUsage : null });
      }
      return method === 'POST' ? json({ ...session, usage: null }) : undefined;
    });
    const pending = provider().callApi('hi');
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await pending;
    // Session totals take precedence over root-turn usage once both are available.
    expect(result.tokenUsage).toMatchObject({ prompt: 110, completion: 20, total: 130 });
    expect(result.cost).toBeGreaterThan(0);
    expect(result.metadata).not.toHaveProperty('usageUnavailable');
    expect(sessionReads).toBe(3);
    const requests = calls();
    const lastSessionRead = requests
      .map((request) => request.method === 'GET' && request.pathname.endsWith('/sess_test'))
      .lastIndexOf(true);
    expect(requests.findIndex((request) => request.method === 'DELETE')).toBeGreaterThan(
      lastSessionRead,
    );
  });

  it.each([undefined, 0, 7])(
    'prices Astra only with an explicit cache-write count (%s)',
    async (cacheWriteTokens) => {
      const sessionUsage = {
        ...usage,
        input_tokens_details: { cached_tokens: 40, cache_write_tokens: cacheWriteTokens },
      };
      mockApi((pathname) =>
        pathname.endsWith('/sessions') || pathname.endsWith('/sess_test')
          ? json({ ...session, usage: sessionUsage })
          : undefined,
      );

      const result = await provider().callApi('hi');
      expect(result.output).toBe('42');
      expect(result.error).toBeUndefined();
      expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 20, cached: 40 });
      if (cacheWriteTokens === undefined) {
        expect(result.cost).toBeUndefined();
      } else {
        expect(result.cost).toBeCloseTo(
          ((60 - cacheWriteTokens) * 10 + 40 + cacheWriteTokens * 12.5 + 20 * 50) / 1e6,
          10,
        );
      }
    },
  );

  it.each([
    { model: 'gpt-6.2-sol', started: '2027-03-01T07:59:59Z', expected: 0.000972 },
    { model: 'gpt-6.2-astra', started: '2027-03-01T08:00:00Z', expected: 0.007776 },
  ])(
    'uses the root turn start to price $model Ultrafast usage',
    async ({ model, started, expected }) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2027-03-02T00:00:00Z'));
      const agent = { model, service_tier: 'ultrafast', reasoning: { effort: 'high' } };
      mockApi((pathname) => {
        if (pathname.endsWith('/turns')) {
          return json(
            page([
              {
                ...turn,
                created_at: Date.parse('2027-03-01T07:00:00Z') / 1000,
                started_at: Date.parse(started) / 1000,
              },
            ]),
          );
        }
        return pathname.endsWith('/sessions') || pathname.endsWith('/sess_test')
          ? json({ ...session, agent })
          : undefined;
      });
      const result = await provider({ agent }).callApi('hi');
      expect(JSON.parse(calls()[0].options!.body as string).agent).toEqual(agent);
      expect(result.output).toBe('42');
      expect(result.cost).toBeCloseTo(expected, 10);
    },
  );

  it('uses the configured service tier when the final session omits it', async () => {
    const standard = await provider().callApi('hi');
    const priority = await provider({
      agent: { model: 'gpt-6-astra', service_tier: 'priority' },
    }).callApi('hi');
    expect(priority.cost).toBeCloseTo(standard.cost! * 2);
  });

  it.each([
    { resource: 'session', status: 200 },
    { resource: 'turn', status: 204 },
  ])(
    'keeps the completed turn when an optional $resource usage read is empty ($status)',
    async ({ resource, status }) => {
      vi.useFakeTimers();
      let sessionReads = 0;
      let emptyReads = 0;
      mockApi((path, method) => {
        if (method !== 'GET') {
          return undefined;
        }
        if (path.endsWith('/sess_test')) {
          sessionReads++;
          if (resource !== 'session' || sessionReads === 1) {
            return json({ ...session, usage: null });
          }
        } else if (resource !== 'turn' || !path.endsWith('/turns/turn_test')) {
          return undefined;
        }
        emptyReads++;
        return new Response(null, { status });
      });
      const pending = provider({ usageTimeoutMs: 25, pollIntervalMs: 5 }).callApi('hi');
      await vi.advanceTimersByTimeAsync(25);
      const result = await pending;
      expect(emptyReads).toBeGreaterThan(0);
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({
        output: '42',
        tokenUsage: { total: usage.total_tokens },
        metadata: { sessionDeleted: true },
      });
      expect(result.metadata).not.toHaveProperty('sessionCancelled');
    },
  );

  it('keeps a successful answer when final usage stays unavailable', async () => {
    vi.useFakeTimers();
    mockApi(withoutUsage);
    const pending = provider({ usageTimeoutMs: 2_000 }).callApi('hi');
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await pending;
    expect(result).toMatchObject({
      output: '42',
      metadata: { usageUnavailable: true, sessionDeleted: true },
    });
    expect(result.error).toBeUndefined();
    expect(result.tokenUsage).toBeUndefined();
    expect(result.cost).toBeUndefined();
  });

  it('rejects non-finite session usage and falls back to the root turn', async () => {
    mockApi((pathname, method) => {
      if (method === 'POST' && pathname.endsWith('/sessions')) {
        return new Response(
          '{"id":"sess_test","status":"idle","agent":{"model":"gpt-6-astra"},"usage":{"input_tokens":1e999,"output_tokens":20,"total_tokens":120}}',
        );
      }
      return undefined;
    });

    const result = await provider({ usageTimeoutMs: 0 }).callApi('hi');

    expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 20, total: 120 });
    expect(result.metadata).not.toHaveProperty('usageUnavailable');
  });

  it.each(
    usageCountFields.flatMap((field) =>
      [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '20'].map((count) => ({ field, count })),
    ),
  )('rejects $field $count and falls back to valid root-turn usage', async ({ field, count }) => {
    const invalid = usageWith(field, count);
    let rootUsage: object = usage;
    mockApi((pathname, method) => {
      if (method === 'DELETE') {
        return undefined;
      }
      if (pathname.endsWith('/turns')) {
        return json(page([{ ...turn, usage: rootUsage }]));
      }
      return pathname.endsWith('/sessions') || pathname.endsWith('/sess_test')
        ? json({ ...session, usage: invalid })
        : undefined;
    });

    const fallback = await provider({ usageTimeoutMs: 0 }).callApi('hi');
    expect(fallback.tokenUsage).toEqual({
      prompt: 100,
      completion: 20,
      total: 120,
      cached: 40,
      completionDetails: { reasoning: 5 },
    });
    expect(fallback.cost).toBeGreaterThan(0);

    rootUsage = invalid;
    const unavailable = await provider({ usageTimeoutMs: 0 }).callApi('hi');
    expect(unavailable).toMatchObject({ output: '42', metadata: { usageUnavailable: true } });
    expect(unavailable.tokenUsage).toBeUndefined();
    expect(unavailable.cost).toBeUndefined();
  });

  it('accepts zero, the largest safe count, and null optional counts', async () => {
    mockApi((pathname, method) =>
      method !== 'DELETE' && (pathname.endsWith('/sessions') || pathname.endsWith('/sess_test'))
        ? json({
            ...session,
            usage: {
              input_tokens: 0,
              output_tokens: Number.MAX_SAFE_INTEGER,
              total_tokens: Number.MAX_SAFE_INTEGER,
              input_tokens_details: { cached_tokens: null },
              output_tokens_details: { reasoning_tokens: null },
            },
          })
        : undefined,
    );
    const result = await provider({ usageTimeoutMs: 0 }).callApi('hi');
    // Null optional counts are reported as absent, never as null.
    expect(result.tokenUsage).toEqual({
      prompt: 0,
      completion: Number.MAX_SAFE_INTEGER,
      total: Number.MAX_SAFE_INTEGER,
      completionDetails: {},
    });
    expect(result.metadata).not.toHaveProperty('usageUnavailable');
  });

  it.each([false, true])(
    'uses valid root usage when session usage is malformed (subagents=%s)',
    async (hasSubagents) => {
      vi.useFakeTimers();
      mockApi((pathname, method) => {
        if (
          method !== 'DELETE' &&
          (pathname.endsWith('/sess_test') || pathname.endsWith('/sessions'))
        ) {
          return json({
            ...session,
            agent: { ...session.agent, multi_agent: { enabled: hasSubagents } },
            usage: {},
          });
        }
        return undefined;
      });
      const pending = provider({ usageTimeoutMs: 1, pollIntervalMs: 1 }).callApi('hi');
      await vi.advanceTimersByTimeAsync(10);
      const result = await pending;

      expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 20, total: 120 });
      if (hasSubagents) {
        expect(result.cost).toBeUndefined();
      } else {
        expect(result.cost).toBeGreaterThan(0);
      }
      expect(result.metadata?.usageUnavailable).toBeUndefined();
      expect(result.metadata?.usageFromRootTurn).toBe(hasSubagents ? true : undefined);
    },
  );

  it('falls back to root-turn usage when session totals lag', async () => {
    vi.useFakeTimers();
    mockApi((pathname, method) =>
      pathname.endsWith('/turns/turn_test') ? json(turn) : withoutUsage(pathname, method),
    );
    const pending = provider().callApi('hi');
    await vi.advanceTimersByTimeAsync(7_000);
    const result = await pending;
    expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 20, total: 120 });
    expect(result.metadata).not.toHaveProperty('usageUnavailable');
    // A single-agent root turn covers all of the session's work, so its usage is not marked.
    expect(result.metadata).not.toHaveProperty('usageFromRootTurn');
    expect(result.metadata).toMatchObject({ sessionDeleted: true });
  });

  describe('multi-agent usage', () => {
    const agent = { ...session.agent, multi_agent: { enabled: true } };

    it('waits past the root-turn grace period for aggregate session usage', async () => {
      vi.useFakeTimers();
      const sessionUsage = { ...usage, input_tokens: 900, total_tokens: 920 };
      let completedAt: number | undefined;
      const elapsedAtLeast = (ms: number) =>
        completedAt !== undefined && Date.now() - completedAt >= ms;
      // Root-turn usage arrives after about 1 s and session totals after about 7 s.
      const routes: [method: string, suffix: string, respond: () => Response][] = [
        ['POST', '/sessions', () => json({ ...session, agent, usage: null })],
        [
          'GET',
          '/turns',
          () => {
            completedAt ??= Date.now();
            return json(page([{ ...turn, usage: null }]));
          },
        ],
        [
          'GET',
          '/turns/turn_test',
          () => json({ ...turn, usage: elapsedAtLeast(1_000) ? usage : null }),
        ],
        [
          'GET',
          '/sess_test',
          () => json({ ...session, agent, usage: elapsedAtLeast(7_000) ? sessionUsage : null }),
        ],
      ];
      mockApi((pathname, method) =>
        routes.find(
          ([routeMethod, suffix]) => method === routeMethod && pathname.endsWith(suffix),
        )?.[2](),
      );
      const pending = provider().callApi('hi');
      await vi.advanceTimersByTimeAsync(8_000);
      const result = await pending;
      expect(result.tokenUsage).toMatchObject({ prompt: 900, completion: 20, total: 920 });
      expect(result.metadata).not.toHaveProperty('usageFromRootTurn');
      expect(result.metadata).not.toHaveProperty('usageUnavailable');
      expect(result.metadata).toMatchObject({ sessionDeleted: true });
    });

    it('marks root-turn usage when session totals are still missing at the usage deadline', async () => {
      vi.useFakeTimers();
      let sessionReads = 0;
      mockApi((pathname, method) => {
        if (method === 'POST' && pathname.endsWith('/sessions')) {
          return json({ ...session, agent, usage: null });
        }
        if (method === 'GET' && pathname.endsWith('/sess_test')) {
          sessionReads++;
          return json({ ...session, agent, usage: null });
        }
        return undefined;
      });
      const pending = provider({ usageTimeoutMs: 8_000 }).callApi('hi');
      await vi.advanceTimersByTimeAsync(8_000);
      const result = await pending;
      expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 20, total: 120 });
      expect(result.metadata).toMatchObject({ usageFromRootTurn: true, sessionDeleted: true });
      expect(result.metadata).not.toHaveProperty('usageUnavailable');
      // Polling continued until the usage deadline instead of stopping after the grace period.
      expect(sessionReads).toBeGreaterThanOrEqual(8);
    });

    // Shapes follow live sessions: session totals equaled the root turn's usage, and each subagent
    // turn reported its own usage from GET /subagents/{id}/turns.
    const subagentTurn = (id: string, input: number, output: number) => ({
      id,
      object: 'agent.session.turn',
      subagent_id: 'subagent_a',
      status: 'completed',
      usage: {
        input_tokens: input,
        input_tokens_details: { cached_tokens: 10 },
        output_tokens: output,
        output_tokens_details: { reasoning_tokens: 3 },
        total_tokens: input + output,
      },
    });
    const mockSubagentTurns = (turnsFor: (subagentId: string, after: string | null) => Response) =>
      vi.mocked(fetchWithRetries).mockImplementation(async (url, options) => {
        const { pathname, searchParams } = new URL(String(url));
        const method = options?.method ?? 'GET';
        const subagentTurns = pathname.match(/\/subagents\/([^/]+)\/turns$/);
        if (subagentTurns) {
          return turnsFor(subagentTurns[1], searchParams.get('after'));
        }
        if (pathname.endsWith('/subagents')) {
          return json(page([{ id: 'subagent_a' }, { id: 'subagent_b' }]));
        }
        return method === 'GET' && pathname.endsWith('/sess_test')
          ? json({ ...session, agent })
          : defaultResponse(pathname, method);
      });

    it('records subagent turn usage beside populated session totals without adding it', async () => {
      vi.useFakeTimers();
      mockSubagentTurns((subagentId, after) => {
        if (subagentId === 'subagent_b') {
          return json(page([subagentTurn('turn_b1', 300, 30)]));
        }
        // Subagent A's turns span two pages.
        return after === 'turn_a1'
          ? json(page([subagentTurn('turn_a2', 200, 20)]))
          : json(page([subagentTurn('turn_a1', 100, 10)], true, 'turn_a1'));
      });
      const pending = provider().callApi('hi');
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await pending;
      // Session totals stay as reported, so subagent usage is never double counted.
      expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 20, total: 120 });
      expect(result.metadata).toMatchObject({
        usageMayExcludeSubagents: true,
        subagentUsage: {
          prompt: 600,
          completion: 60,
          total: 660,
          cached: 30,
          completionDetails: { reasoning: 9 },
        },
        sessionDeleted: true,
      });
      expect(result.metadata).not.toHaveProperty('usageFromRootTurn');
    });

    it.each(usageCountFields)(
      'omits subagent usage when the sum of %s is not a safe integer',
      async (field) => {
        const zero = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
        mockSubagentTurns((id) => {
          const count = id === 'subagent_a' ? Number.MAX_SAFE_INTEGER : 1;
          return json(page([{ ...subagentTurn(id, 0, 0), usage: usageWith(field, count, zero) }]));
        });
        const result = await provider().callApi('hi');
        expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 20, total: 120 });
        expect(result.metadata).toMatchObject({ usageMayExcludeSubagents: true });
        expect(result.metadata).not.toHaveProperty('subagentUsage');
      },
    );

    it.each([
      { reason: 'a failed turns read', respond: () => apiError(403, 'missing api.agents.read') },
      {
        // The valid turn would otherwise be reported as a partial sum.
        reason: 'a turn without usage',
        respond: () =>
          json(
            page([
              subagentTurn('turn_a1', 1, 1),
              { ...subagentTurn('turn_a2', 1, 1), usage: null },
            ]),
          ),
      },
    ])(
      'keeps marked session totals and omits subagent usage after $reason',
      async ({ respond }) => {
        vi.useFakeTimers();
        mockSubagentTurns(respond);
        const pending = provider().callApi('hi');
        await vi.advanceTimersByTimeAsync(1_000);
        const result = await pending;
        expect(result.output).toBe('42');
        expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 20, total: 120 });
        expect(result.metadata).toMatchObject({
          usageMayExcludeSubagents: true,
          sessionDeleted: true,
        });
        expect(result.metadata).not.toHaveProperty('subagentUsage');
      },
    );

    it('drops inherited credential headers when a prompt changes endpoints', async () => {
      await provider({
        apiBaseUrl: 'https://gateway.example/v1',
        headers: { 'X-Gateway-Auth': 'gateway-secret', 'X-Tenant-Id': 'tenant-a' },
      }).callApi('hi', {
        vars: {},
        prompt: {
          raw: 'hi',
          label: 'test',
          config: { apiBaseUrl: 'https://prompt.example/v1' },
        },
      });
      const headers = new Headers(vi.mocked(fetchWithRetries).mock.calls[0][1]?.headers);
      expect(headers.get('X-Gateway-Auth')).toBeNull();
      expect(headers.get('X-Tenant-Id')).toBe('tenant-a');
    });

    it('propagates eval cancellation while reading subagent turns', async () => {
      const controller = new AbortController();
      mockSubagentTurns(() => {
        controller.abort(new Error('cancel eval'));
        return apiError(403, 'cancelled');
      });
      await expect(
        provider().callApi('hi', undefined, { abortSignal: controller.signal }),
      ).rejects.toThrow('cancel eval');
      expect(calls().at(-1)?.method).toBe('DELETE');
    });
  });

  it('starts no optional usage reads with a zero budget', async () => {
    vi.useFakeTimers();
    mockApi(withoutUsage);
    const pending = provider({ usageTimeoutMs: 0 }).callApi('hi');
    await vi.advanceTimersByTimeAsync(0);
    const result = await pending;
    expect(result.metadata).toMatchObject({ usageUnavailable: true, sessionDeleted: true });
    expect(
      calls().filter(
        (request) => request.method === 'GET' && request.pathname.endsWith('/sess_test'),
      ),
    ).toHaveLength(1);
    expect(calls().some((request) => request.pathname.endsWith('/turns/turn_test'))).toBe(false);
  });

  it('refreshes usage immediately when its budget is shorter than the poll interval', async () => {
    vi.useFakeTimers();
    let sessionReads = 0;
    mockApi((path, method) => {
      if (method === 'GET' && path.endsWith('/sess_test') && ++sessionReads > 1) {
        return json(session);
      }
      return withoutUsage(path, method);
    });
    const pending = provider({ usageTimeoutMs: 500, pollIntervalMs: 1_000 }).callApi('hi');
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionReads).toBe(2);
    await expect(pending).resolves.toMatchObject({
      output: '42',
      tokenUsage: { total: usage.total_tokens },
      metadata: { sessionDeleted: true },
    });
  });

  it.each(['usage deadline', 'eval cancellation'] as const)(
    'interrupts an in-flight usage request on %s',
    async (stop) => {
      vi.useFakeTimers();
      const initialSession = { ...session, usage: null };
      const initialTurn = { ...turn, usage: null };
      const stalledRead = vi.fn<typeof fetchWithRetries>((_url, options) => {
        const signal = options!.signal!;
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      });
      vi.mocked(fetchWithRetries)
        .mockResolvedValueOnce(json(initialSession))
        .mockResolvedValueOnce(json(page([initialTurn])))
        .mockResolvedValueOnce(json(initialSession))
        .mockResolvedValueOnce(json(page([message])))
        .mockImplementationOnce(stalledRead)
        .mockResolvedValueOnce(json(turn));
      const controller = new AbortController();
      const pending = provider({ usageTimeoutMs: 25, pollIntervalMs: 5 }).callApi('hi', undefined, {
        abortSignal: controller.signal,
      });
      await vi.advanceTimersByTimeAsync(5);
      expect(stalledRead).toHaveBeenCalledOnce();
      if (stop === 'eval cancellation') {
        const rejected = expect(pending).rejects.toThrow('cancel eval');
        controller.abort(new Error('cancel eval'));
        await rejected;
      } else {
        await vi.advanceTimersByTimeAsync(20);
        expect(stalledRead.mock.calls[0][1]?.signal?.aborted).toBe(true);
        // The root turn reported usage before the stalled session read hit its deadline.
        expect(await pending).toMatchObject({
          output: '42',
          tokenUsage: { total: usage.total_tokens },
          metadata: { sessionDeleted: true },
        });
      }
      expect(calls().at(-1)?.method).toBe('DELETE');
      expect(calls().at(-1)?.options?.signal?.aborted).toBe(false);
    },
  );

  it('does not turn a completed answer into a timeout while waiting for usage', async () => {
    vi.useFakeTimers();
    mockApi(withoutUsage);
    const pending = provider({ timeoutMs: 1_500 }).callApi('hi');
    await vi.advanceTimersByTimeAsync(1_500);
    const result = await pending;
    expect(result).toMatchObject({
      output: '42',
      metadata: { usageUnavailable: true, sessionDeleted: true },
    });
    expect(result.error).toBeUndefined();
  });

  it('propagates eval cancellation while waiting for usage', async () => {
    vi.useFakeTimers();
    mockApi(withoutUsage);
    const controller = new AbortController();
    const pending = provider().callApi('hi', undefined, { abortSignal: controller.signal });
    const rejected = expect(pending).rejects.toThrow('cancel eval');
    await vi.advanceTimersByTimeAsync(500);
    controller.abort(new Error('cancel eval'));
    await rejected;
    expect(calls().at(-1)?.method).toBe('DELETE');
  });

  it('accepts completed assistant output when the API leaves its phase unset', async () => {
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([turn])))
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([{ ...message, phase: null }])));
    expect(await provider().callApi('hi')).toMatchObject({ output: '42' });
  });

  describe('configured header redaction', () => {
    const mcpTools = [
      {
        type: 'mcp',
        server_label: 'docs',
        server_url: 'https://mcp.example/sse',
        headers: { 'X-MCP-Custom': 'opaque-value-7294', 'Content-Type': 'application/json' },
      },
    ];
    const echoed =
      'MCP rejected X-MCP-Custom: opaque-value-7294 with Content-Type application/json';

    it('redacts an echoed MCP header value from HTTP errors', async () => {
      vi.mocked(fetchWithRetries).mockResolvedValueOnce(apiError(400, echoed));
      const result = await provider({ agent: { tools: mcpTools } }).callApi('hi');
      expect(result.error).toContain('HTTP 400');
      expect(result.error).not.toContain('opaque-value-7294');
      // Values of known non-credential headers stay readable.
      expect(result.error).toContain('Content-Type application/json');
    });

    it('redacts an echoed MCP header value from turn errors', async () => {
      mockApi((pathname) =>
        pathname.endsWith('/turns')
          ? json(page([{ ...turn, status: 'failed', error: { message: echoed } }]))
          : undefined,
      );
      const result = await provider({ agent: { tools: mcpTools } }).callApi('hi');
      expect(result.error).toContain(
        'Agents API turn failed: MCP rejected X-MCP-Custom: [REDACTED]',
      );
      expect(result.error).not.toContain('opaque-value-7294');
    });

    it('redacts provider and nested header values outside the allowlist', async () => {
      vi.mocked(fetchWithRetries).mockResolvedValueOnce(
        apiError(
          400,
          'Rejected tenant-routing-value and nested-header-value for promptfoo-eval-agent',
        ),
      );
      const result = await provider({
        headers: { 'X-Tenant': 'tenant-routing-value', 'User-Agent': 'promptfoo-eval-agent' },
        agent: {
          tools: [{ type: 'mcp', headers: { 'X-Outer': { 'X-Inner': 'nested-header-value' } } }],
        },
      }).callApi('hi');
      expect(result.error).not.toContain('tenant-routing-value');
      expect(result.error).not.toContain('nested-header-value');
      expect(result.error).toContain('promptfoo-eval-agent');
    });
  });

  it('preserves API validation details while redacting echoed credentials', async () => {
    vi.mocked(fetchWithRetries).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            message:
              'Invalid environment promptfoo-qa for test-key, alternate_credential_value, and nested_secret',
          },
        }),
        { status: 400 },
      ),
    );
    const result = await provider({
      headers: { 'X-Api-Key': 'alternate_credential_value' },
      agent: { tools: [{ headers: { Authorization: 'nested_secret' } }] },
    }).callApi('hi');
    expect(result.error).toContain('Invalid environment promptfoo-qa');
    expect(result.error).not.toContain('test-key');
    expect(result.error).not.toContain('alternate_credential_value');
    expect(result.error).not.toContain('nested_secret');
    expect(result.error).toContain('[REDACTED]');
  });

  it('redacts credentials echoed in failed turn errors without mangling short values', async () => {
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(
        json(
          page([
            {
              ...turn,
              status: 'failed',
              error: {
                code: 'mcp_error',
                message:
                  'MCP rejected Authorization: Bearer nested-token-value (nested-token-value), subscription-secret-value, and query-secret-value for req_1a2b at index 1',
              },
            },
          ]),
        ),
      );
    const result = await provider({
      headers: { 'x-api-key': '1' },
      agent: {
        tools: [
          {
            type: 'mcp',
            server_url: 'https://mcp.example/sse?key=query-secret-value',
            headers: {
              Authorization: 'Bearer nested-token-value',
              'X-Subscription-Key': 'subscription-secret-value',
            },
          },
        ],
      },
    }).callApi('hi');
    expect(result.error).toContain('Agents API turn failed: MCP rejected Authorization:');
    expect(result.error).toContain('for req_1a2b at index 1');
    for (const secret of [
      'nested-token-value',
      'subscription-secret-value',
      'query-secret-value',
    ]) {
      expect(result.error).not.toContain(secret);
    }
    expect(result.metadata).toMatchObject({ sessionDeleted: true });
  });

  const credentialUrl =
    'https://gateway-user-name:gateway-password-value@gateway.example/v1?api-key=query+secret/value';

  it.each([
    {
      source: 'provider config',
      options: { config: { apiKey: 'test-key', apiBaseUrl: credentialUrl } },
      processEnv: {},
    },
    {
      source: 'OPENAI_BASE_URL',
      options: { config: { apiKey: 'test-key' } },
      processEnv: { OPENAI_BASE_URL: credentialUrl },
    },
    {
      source: 'scoped env overrides',
      options: { config: { apiKey: 'test-key' }, env: { OPENAI_API_BASE_URL: credentialUrl } },
      processEnv: {},
    },
  ])('redacts base URL credentials from $source in API errors', async ({ options, processEnv }) => {
    mockProcessEnv(processEnv);
    vi.mocked(fetchWithRetries).mockResolvedValueOnce(
      apiError(401, `Gateway rejected ${credentialUrl}`),
    );
    const result = await new OpenAiAgentsApiProvider('', options).callApi('hi');
    expect(result.error).toContain('HTTP 401');
    expect(result.error).toContain('Gateway rejected https://');
    for (const secret of ['gateway-user-name', 'gateway-password-value', 'query+secret/value']) {
      expect(result.error).not.toContain(secret);
    }
  });

  describe('short credential redaction', () => {
    const shortHeaderGateway = () =>
      new OpenAiAgentsApiProvider('', {
        config: { apiBaseUrl: 'https://gateway.example/v1', headers: { 'api-key': 's3cr3t' } },
      });

    it('redacts a short header credential echoed in an HTTP error', async () => {
      vi.mocked(fetchWithRetries).mockResolvedValueOnce(
        apiError(400, 'Invalid api-key: s3cr3t in {"api-key":"s3cr3t"} and ?api-key=s3cr3t'),
      );
      const result = await shortHeaderGateway().callApi('hi');
      expect(result.error).toContain('HTTP 400');
      expect(result.error).toContain('Invalid api-key: [REDACTED] in {"api-key":"[REDACTED]"}');
      expect(result.error).not.toContain('s3cr3t');
    });

    it('redacts a short URL password echoed in a turn error', async () => {
      mockApi((pathname) =>
        pathname.endsWith('/turns')
          ? json(
              page([
                {
                  ...turn,
                  status: 'failed',
                  error: {
                    message: 'Gateway rejected password pa55wd for gw-user:pa55wd@gateway.example',
                  },
                },
              ]),
            )
          : undefined,
      );
      const result = await new OpenAiAgentsApiProvider('', {
        config: { apiBaseUrl: 'https://gw-user:pa55wd@gateway.example/v1' },
      }).callApi('hi');
      expect(result.error).toContain(
        'Agents API turn failed: Gateway rejected password [REDACTED]',
      );
      expect(result.error).not.toContain('pa55wd');
      expect(result.metadata).toMatchObject({ sessionDeleted: true });
    });

    it('redacts a short credential in provider debug logs', async () => {
      const debug = vi.spyOn(logger, 'debug');
      mockApi((pathname) => {
        if (pathname.endsWith('/events')) {
          return apiError(400, 'no active turn to cancel for api-key s3cr3t');
        }
        return pathname.endsWith('/turns')
          ? json(page([{ ...turn, status: 'failed', error: { message: 'stopped' } }]))
          : undefined;
      });
      const result = await shortHeaderGateway().callApi('hi');
      expect(result.metadata).toMatchObject({ sessionDeleted: true });
      const logged = JSON.stringify(debug.mock.calls);
      expect(logged).toContain('Session cancellation was not accepted');
      expect(logged).toContain('api-key [REDACTED]');
      expect(logged).not.toContain('s3cr3t');
    });

    it('keeps Agents API response bodies out of the generic request log', async () => {
      await shortHeaderGateway().callApi('hi');
      const silent = vi
        .mocked(fetchWithRetries)
        .mock.calls.map(([, request]) => new Headers(request!.headers).get('x-promptfoo-silent'));
      expect(silent.length).toBeGreaterThan(0);
      expect(silent.every((value) => value === 'true')).toBe(true);
    });

    it('leaves a short credential inside unrelated words', async () => {
      vi.mocked(fetchWithRetries).mockResolvedValueOnce(
        apiError(400, 's3cr3tive, xs3cr3t, and s3cr3t_id are unrelated; api-key s3cr3t is not'),
      );
      const result = await shortHeaderGateway().callApi('hi');
      expect(result.error).toContain(
        's3cr3tive, xs3cr3t, and s3cr3t_id are unrelated; api-key [REDACTED] is not',
      );
    });
  });

  it('redacts failed session errors and OpenAI-style keys', async () => {
    vi.mocked(fetchWithRetries).mockResolvedValueOnce(
      json({
        ...session,
        status: 'failed',
        error: 'Rejected sk-live1234567890abcdefXYZ for test-key',
      }),
    );
    const result = await provider().callApi('hi');
    expect(result.error).toBe('Agents API session failed: Rejected [REDACTED] for [REDACTED]');
    expect(result.metadata).toMatchObject({ sessionCancelled: true, sessionDeleted: true });
  });

  it('limits error detail length', async () => {
    vi.mocked(fetchWithRetries).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: { message: 'x'.repeat(4_000) },
        }),
        { status: 400 },
      ),
    );
    const result = await provider().callApi('hi');
    expect(result.error).toContain('HTTP 400');
    expect(result.error!.length).toBeLessThan(1_100);
  });

  it('reads successful streamless polyfill responses', async () => {
    vi.mocked(fetchWithRetries).mockImplementation(async (url, options) => {
      const response = defaultResponse(new URL(String(url)).pathname, options?.method);
      return {
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
        body: null,
        text: () => response.text(),
      } as unknown as Response;
    });
    expect(await provider().callApi('hi')).toMatchObject({ output: '42' });
  });

  it('preserves error details from a streamless polyfill', async () => {
    vi.mocked(fetchWithRetries).mockResolvedValueOnce({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      headers: new Headers(),
      body: null,
      text: async () => JSON.stringify({ error: { message: 'invalid session option' } }),
    } as unknown as Response);
    expect(await provider().callApi('hi')).toMatchObject({
      error: expect.stringContaining('invalid session option'),
    });
  });

  it('stops reading oversized successful response streams', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(16 * 1024 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.mocked(fetchWithRetries).mockResolvedValueOnce(new Response(body));
    expect((await provider().callApi('hi')).error).toBeDefined();
    expect(cancelled).toBe(true);
  });

  it('stops reading oversized error streams and cancels the body', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode('x'.repeat(1_024)));
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.mocked(fetchWithRetries).mockResolvedValueOnce(new Response(body, { status: 400 }));
    expect(await provider().callApi('hi')).toMatchObject({
      error: expect.stringContaining('HTTP 400'),
    });
    expect(cancelled).toBe(true);
  });

  it.each([true, false])(
    'does not price aggregate subagent usage (enabled=%s)',
    async (enabled) => {
      vi.mocked(fetchWithRetries)
        .mockResolvedValueOnce(json(session))
        .mockResolvedValueOnce(json(page([turn])))
        .mockResolvedValueOnce(
          json({ ...session, agent: { ...session.agent, multi_agent: { enabled } } }),
        )
        .mockResolvedValueOnce(
          json(
            page([
              ...(enabled ? [] : [{ id: 'child', type: 'create_subagent_call', turn_id: turn.id }]),
              message,
            ]),
          ),
        );
      const result = await provider().callApi('hi');
      expect(result.output).toBe('42');
      expect(result.tokenUsage?.total).toBe(120);
      expect(result.cost).toBeUndefined();
      expect(result.metadata?.costScope).toBe('unavailable for aggregate subagent usage');
    },
  );
});
