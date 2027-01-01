import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  addTraceProcessor,
  BatchTraceProcessor,
  getGlobalTraceProvider,
  MultiTracingProcessor,
  Span,
  type SpanData,
  setDefaultOpenAITracingExporter,
  setTraceProcessors,
  setTracingDisabled,
  setTracingIdGenerator,
  tool,
  withGenerationSpan,
} from '@openai/agents';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { runDbMigrations } from '../../../src/migrate';
import Eval from '../../../src/models/eval';
import { OTLPTracingExporter } from '../../../src/providers/openai/agents-tracing';
import { OTLPReceiver } from '../../../src/tracing/otlpReceiver';
import { decodeExportTraceServiceRequest } from '../../../src/tracing/protobuf';
import { getTraceStore } from '../../../src/tracing/store';
import { mockProcessEnv, PROXY_ENV_KEYS } from '../../util/utils';
import {
  finalOutput,
  functionOutput,
  installResponsesApi,
  restoreModelProvider,
} from './agentsTestUtils';

import type { OpenAiAgentsOptions } from '../../../src/providers/openai/agents-types';

const servers: Server[] = [];
let json: string;
let publicNames: string[];
let privateEndpoint: Record<'json' | 'protobuf', string>;
let evaluationId: string;
let traceId: string;
const processor = new MultiTracingProcessor();
const exporter = new OTLPTracingExporter();
const newId = () => randomUUID().replaceAll('-', '');

async function endpoint(format: 'json' | 'protobuf', redactAttributes: string[] = []) {
  const app = express();
  if (!redactAttributes.length) {
    // Storage deduplicates IDs. Count on the wire to catch duplicate sends.
    app.use(express.json(), (req, _res, next) => {
      for (const resource of req.body.resourceSpans) {
        for (const scope of resource.scopeSpans) {
          for (const span of scope.spans) {
            publicNames.push(span.name);
          }
        }
      }
      next();
    });
  }
  app.use(new OTLPReceiver({ acceptFormats: [format], redactAttributes }).getApp());
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}

beforeAll(async () => {
  await runDbMigrations();
  evaluationId = (await Eval.create({}, [])).id;
  json = await endpoint('json');
  privateEndpoint = {
    json: await endpoint('json', ['customer']),
    protobuf: await endpoint('protobuf', ['customer']),
  };
});

beforeEach(() => {
  publicNames = [];
  traceId = newId();
  return mockProcessEnv({ NO_PROXY: '127.0.0.1' }, { clearPrefixes: PROXY_ENV_KEYS });
});

afterAll(async () => {
  for (const server of servers) {
    server.close();
    await once(server, 'close');
  }
});

function span(data: SpanData, options: Partial<ConstructorParameters<typeof Span>[0]> = {}) {
  return new Span(
    {
      startedAt: '2026-05-06T12:00:00.000Z',
      endedAt: '2026-05-06T12:00:01.000Z',
      traceId: 'trace_' + traceId,
      ...options,
      traceMetadata: {
        'promptfoo.otlp_endpoint': json,
        'evaluation.id': evaluationId,
        'test.case.id': 'case-1',
        ...options.traceMetadata,
      },
      data,
    },
    processor,
  );
}

const stored = (id = traceId) => getTraceStore().getSpans(id, { sanitizeAttributes: false });

it('exports matching parent and child IDs in mixed JSON and protobuf destinations', async () => {
  const bodies = new Map<string, Buffer>();
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      bodies.set(req.headers['content-type']!, Buffer.concat(chunks));
      res.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const destination = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const make = (format: 'json' | 'protobuf', spanId: string, parentId?: string) =>
    new Span(
      {
        traceId: 'trace_0123456789abcdef0123456789abcdef',
        spanId,
        parentId,
        startedAt: '2026-05-06T12:00:00.000Z',
        endedAt: '2026-05-06T12:00:01.000Z',
        traceMetadata: {
          'promptfoo.otlp_endpoint': destination,
          'promptfoo.otlp_format': format,
          'promptfoo.service_name': 'fixture',
        },
        data: { type: 'custom', name: 'fixture', data: {} },
      },
      processor,
    );
  try {
    await exporter.export(
      (['json', 'protobuf'] as const).flatMap((format) => [
        make(format, 'span_0123456789abcdef'),
        make(format, 'span_fedcba9876543210', 'span_0123456789abcdef'),
      ]),
    );
    const binary = bodies.get('application/x-protobuf')!;
    // Captured from the unmodified exporter for this same input.
    expect(binary).toEqual(
      Buffer.from(
        'Ct4CChsKGQoMc2VydmljZS5uYW1lEgkKB2ZpeHR1cmUSvgIKEgoQb3BlbmFpLWFnZW50cy1qcxKNAQoQASNFZ4mrze8BI0VniavN7xIIASNFZ4mrze8qB2ZpeHR1cmUwATkAgDQqJ/isGEEASs9lJ/isGEojChdvcGVuYWkuYWdlbnRzLnNwYW5fdHlwZRIICgZjdXN0b21KKwoeb3BlbmFpLmFnZW50cy5jdXN0b21fc3Bhbi5uYW1lEgkKB2ZpeHR1cmV6ABKXAQoQASNFZ4mrze8BI0VniavN7xII/ty6mHZUMhAiCAEjRWeJq83vKgdmaXh0dXJlMAE5AIA0Kif4rBhBAErPZSf4rBhKIwoXb3BlbmFpLmFnZW50cy5zcGFuX3R5cGUSCAoGY3VzdG9tSisKHm9wZW5haS5hZ2VudHMuY3VzdG9tX3NwYW4ubmFtZRIJCgdmaXh0dXJlegA=',
        'base64',
      ),
    );
    const jsonSpans = JSON.parse(bodies.get('application/json')!.toString()).resourceSpans[0]
      .scopeSpans[0].spans;
    const binarySpans = (await decodeExportTraceServiceRequest(binary)).resourceSpans[0]
      .scopeSpans[0].spans;
    const identities = [
      {
        traceId: '0123456789abcdef0123456789abcdef',
        spanId: '0123456789abcdef',
        parentSpanId: undefined,
      },
      {
        traceId: '0123456789abcdef0123456789abcdef',
        spanId: 'fedcba9876543210',
        parentSpanId: '0123456789abcdef',
      },
    ];
    expect(
      jsonSpans.map(({ traceId, spanId, parentSpanId }: any) => ({
        traceId,
        spanId,
        parentSpanId,
      })),
    ).toEqual(identities);
    expect(
      binarySpans.map(({ traceId, spanId, parentSpanId }) => ({
        traceId: Buffer.from(traceId).toString('hex'),
        spanId: Buffer.from(spanId).toString('hex'),
        parentSpanId: parentSpanId?.length ? Buffer.from(parentSpanId).toString('hex') : undefined,
      })),
    ).toEqual(identities);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

it.each(['json', 'protobuf'] as const)(
  'sends private %s spans to their own collector amid a public JSON trace',
  async (format) => {
    const other = newId();
    const common = { spanId: 'span_0123456789abcdef00000001' };
    const first = span(
      { type: 'response', response_id: 'resp_partial' },
      {
        ...common,
        traceMetadata: { customer: 'Alice', 'promptfoo.service_name': 'support-service' },
      },
    );
    const second = span(
      { type: 'response', _response: { id: 'resp_456', model: 'gpt-4.1-2025-04-14' } },
      {
        ...common,
        traceId: 'trace_' + other,
        error: { message: 'order missing' },
        traceMetadata: {
          'promptfoo.otlp_endpoint': privateEndpoint[format],
          'promptfoo.otlp_format': format,
          'promptfoo.request_model': 'support-agent-alias',
          'promptfoo.parent_span_id': 'fedcba9876543210',
          'test.case.id': 'case-2',
          customer: 'Bob',
        },
      },
    );
    const child = span(
      {
        type: 'generation',
        model: 'gpt-4.1',
        usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 },
      },
      {
        parentId: first.spanId,
        spanId: 'span_1122334455667788',
      },
    );
    await exporter.export([first, second, child]);
    const a = await stored();
    const b = await stored(other);
    expect(a).toMatchObject([
      {
        spanId: '0123456789abcdef',
        parentSpanId: undefined,
        name: 'chat unknown-model',
        attributes: {
          'service.name': 'support-service',
          'otel.scope.name': 'openai-agents-js',
          'trace.metadata.customer': 'Alice',
          'gen_ai.operation.name': 'chat',
          'gen_ai.provider.name': 'openai',
          'openai.api.type': 'responses',
          'gen_ai.response.id': 'resp_partial',
        },
      },
      {
        spanId: '1122334455667788',
        parentSpanId: '0123456789abcdef',
        name: 'chat gpt-4.1',
        attributes: {
          'service.name': 'promptfoo',
          'otel.span.kind_code': 3,
          'gen_ai.operation.name': 'chat',
          'gen_ai.provider.name': 'openai',
          'gen_ai.request.model': 'gpt-4.1',
          'gen_ai.usage.input_tokens': 12,
          'gen_ai.usage.output_tokens': 8,
          'promptfoo.usage.total_tokens': 20,
        },
      },
    ]);
    expect(b).toMatchObject([
      {
        spanId: '0123456789abcdef',
        parentSpanId: 'fedcba9876543210',
        startTime: 1778068800000,
        endTime: 1778068801000,
        statusCode: 2,
        statusMessage: 'order missing',
        attributes: {
          'test.case.id': 'case-2',
          'service.name': 'promptfoo',
          'otel.scope.name': 'openai-agents-js',
          'gen_ai.request.model': 'support-agent-alias',
          'gen_ai.response.model': 'gpt-4.1-2025-04-14',
          'gen_ai.response.id': 'resp_456',
          'trace.metadata.customer': '[REDACTED]',
        },
      },
    ]);
    expect(publicNames).toHaveLength(2);
    expect(a[0].attributes).not.toHaveProperty('gen_ai.request.model');
    expect(a[1].attributes).not.toHaveProperty('gen_ai.usage.total_tokens');
    for (const record of [...a, ...b]) {
      expect(Object.keys(record.attributes!)).not.toContainEqual(
        expect.stringMatching(/^trace\.metadata\.promptfoo\./),
      );
    }
  },
);

it('maps a sandbox span into command evidence', async () => {
  await exporter.export([
    span({
      type: 'custom',
      name: 'sandbox.exec',
      data: { cmd: ['cat', 'repo/task.md'], workdir: 'repo' },
    }),
  ]);
  expect(await stored()).toMatchObject([
    {
      name: 'sandbox.exec',
      attributes: {
        command: 'cat repo/task.md',
        cmd: ['cat', 'repo/task.md'],
        'openai.agents.custom_span.name': 'sandbox.exec',
        'openai.agents.span_type': 'custom',
        workdir: 'repo',
      },
    },
  ]);
});

describe('provider registration and routing', () => {
  const flush = () => getGlobalTraceProvider().forceFlush();
  let reply: Parameters<typeof installResponsesApi>[0];
  let state: typeof import('../../../src/cliState')['default'];
  let Provider: typeof import('../../../src/providers/openai/agents')['OpenAiAgentsProvider'];

  beforeEach(async () => {
    // Start each registration check with a cold provider module and local SDK processors.
    vi.resetModules();
    state = (await import('../../../src/cliState')).default;
    Provider = (await import('../../../src/providers/openai/agents')).OpenAiAgentsProvider;
    setTraceProcessors([]);
    reply = () => finalOutput();
    installResponsesApi((req) => reply(req));
    setTracingDisabled(false);
  });
  afterEach(async () => {
    setTracingIdGenerator();
    await getGlobalTraceProvider().shutdown();
    setDefaultOpenAITracingExporter();
    restoreModelProvider();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const parent = 'fedcba9876543210';
  const link = (id = traceId, spanId = parent) => '00-' + id + '-' + spanId + '-01';

  function invoke(
    label: string,
    traceparent?: string,
    config: OpenAiAgentsOptions = {},
    explicit?: string,
  ) {
    return new Provider('support', {
      config: { agent: { name: label, instructions: 'Help', model: label }, ...config },
      env: { PROMPTFOO_TRACING_ENABLED: explicit },
    }).callApi(label, {
      traceparent,
      evaluationId,
      testCaseId: 'case-' + label,
      prompt: { raw: label, label },
      vars: {},
    });
  }

  it('persists the task, agent, turn and sibling model/tool under their SDK parents', async () => {
    const usage = {
      input_tokens: 10,
      output_tokens: 4,
      cached_input_tokens: 3,
      cache_write_input_tokens: 0,
    };
    const taskUsage = { ...usage, requests: 1, total_tokens: 14 };
    const ids = [
      '1122334455667788aa000001',
      '2233445566778899aa000002',
      '33445566778899aaaa000003',
      '445566778899aabbaa000004',
      '5566778899aabbccaa000005',
    ];
    setTracingIdGenerator({ generateSpanId: () => 'span_' + (ids.shift() ?? newId()) });
    vi.stubEnv('OPENAI_DEFAULT_MODEL', 'gpt-4.1');
    const lookup = tool({
      name: 'lookup_order',
      description: 'Lookup order',
      parameters: z.object({ order_id: z.string() }),
      execute: () => ({ status: 'shipped' }),
    });
    reply = () => functionOutput('lookup_order', '{"order_id":"123"}');
    await invoke('lookup', link(), {
      otlpEndpoint: json,
      agent: {
        name: 'Support Agent',
        instructions: 'Find the order',
        tools: [lookup],
        toolUseBehavior: 'stop_on_first_tool',
      },
    });
    await flush();
    expect(publicNames).toHaveLength(5);
    const spans = (await stored()).sort((a, b) => a.spanId.localeCompare(b.spanId));
    expect(spans.map((s) => [s.name, s.spanId, s.parentSpanId])).toEqual([
      ['agent.task', '1122334455667788', parent],
      ['invoke_agent Support Agent', '2233445566778899', '1122334455667788'],
      ['agent.turn', '33445566778899aa', '2233445566778899'],
      ['chat gpt-4.1', '445566778899aabb', '33445566778899aa'],
      ['execute_tool lookup_order', '5566778899aabbcc', '33445566778899aa'],
    ]);
    const [task, agent, turn, model, action] = spans.map((s) => s.attributes);
    expect(task).toMatchObject({
      'otel.span.kind_code': 1,
      'agent.name': 'Agent workflow',
    });
    expect(agent).toMatchObject({
      'otel.span.kind_code': 1,
      'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.agent.name': 'Support Agent',
      'agent.name': 'Support Agent',
    });
    expect(turn).toMatchObject({
      'otel.span.kind_code': 1,
      'agent.turn': 1,
      'agent.agent_name': 'Support Agent',
    });
    expect(model).toMatchObject({
      'otel.span.kind_code': 3,
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'openai',
      'gen_ai.response.model': 'gpt-4.1',
      'gen_ai.response.id': 'response_1',
      'gen_ai.usage.input_tokens': 10,
      'gen_ai.usage.output_tokens': 4,
      'gen_ai.usage.cache_read.input_tokens': 3,
      'gen_ai.usage.reasoning.output_tokens': 2,
      'openai.api.type': 'responses',
      'openai.agents.span_type': 'response',
      'openai.response_id': 'response_1',
      'promptfoo.usage.total_tokens': 14,
    });
    expect(action).toMatchObject({
      'otel.span.kind_code': 1,
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': 'lookup_order',
      'openai.agents.span_type': 'function',
      'tool.arguments': '{"order_id":"123"}',
      'tool.name': 'lookup_order',
      'tool.output': '{"status":"shipped"}',
      'evaluation.id': evaluationId,
      'test.case.id': 'case-lookup',
    });
    expect(JSON.parse(String(task?.['agent.usage']))).toEqual(taskUsage);
    expect(JSON.parse(String(turn?.['agent.usage']))).toEqual(usage);
    expect(model).not.toHaveProperty('gen_ai.request.model');
  });

  it.each([
    ['file', 'true', undefined, true],
    ['suite', 'true', undefined, true],
    ['suite', 'true', 'false', false],
    ['suite', 'true', '', false],
    ['suite', 'false', 'true', true],
  ] as const)('honors %s tracing=%s and provider=%s', async (layer, scoped, explicit, enabled) => {
    const scope =
      layer === 'file' ? state.withEnvFileOverrides.bind(state) : state.withEnv.bind(state);
    await scope({ PROMPTFOO_TRACING_ENABLED: scoped }, () =>
      invoke('hello', undefined, { otlpEndpoint: json }, explicit),
    );
    await flush();
    expect(publicNames.includes('chat hello')).toBe(enabled);
  });

  it('sends failed model spans to the default collector after explicit opt-in', async () => {
    const send = globalThis.fetch;
    const collector = vi.spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
      if (url !== 'http://localhost:4318/v1/traces') {
        throw new Error('Unexpected collector ' + url);
      }
      return send(json + '/v1/traces', options);
    });
    await invoke('off', link());
    await flush();
    expect(collector).not.toHaveBeenCalled();
    reply = () => Response.json({ error: { message: 'Denied' } }, { status: 400 });
    await expect(invoke('failed', link(), { tracing: true })).rejects.toThrow('Denied');
    await flush();
    const model = (await stored()).find((s) => s.name === 'chat unknown-model');
    expect(model).toMatchObject({
      statusCode: 2,
      statusMessage: '400 Denied',
      attributes: { 'gen_ai.request.model': 'failed' },
    });
    expect(model?.attributes).not.toHaveProperty('gen_ai.response.id');
  });

  it('keeps concurrent traces on their own collectors and restores the outer receiver', async () => {
    const peer = vi.fn(async () => {});
    addTraceProcessor(new BatchTraceProcessor({ export: peer }));
    const receiver = (url: string, format: 'json' | 'protobuf') => ({
      enabled: true,
      otlp: {
        http: {
          enabled: true,
          port: Number(new URL(url).port),
          host: '127.0.0.1',
          acceptFormats: [format],
        },
      },
    });
    const privateParent = '0123456789abcdef';
    const ids = { public: traceId, private: newId(), explicit: newId(), restored: newId() };
    await state.withRequestTracingConfig(receiver(json, 'json'), async () => {
      await Promise.all([
        invoke('public', link(ids.public)),
        state.withRequestTracingConfig(receiver(privateEndpoint.protobuf, 'protobuf'), async () => {
          await invoke('private', link(ids.private, privateParent));
          await invoke('explicit', link(ids.explicit), { otlpEndpoint: json });
        }),
      ]);
      await invoke('restored', link(ids.restored));
    });
    await flush();
    expect(peer).toHaveBeenCalled();
    expect(publicNames.filter((n) => n.startsWith('chat ')).sort()).toEqual([
      'chat explicit',
      'chat public',
      'chat restored',
    ]);
    for (const [label, id] of Object.entries(ids)) {
      const spans = await stored(id);
      expect(spans.find((s) => s.name === 'agent.task')?.parentSpanId).toBe(
        label === 'private' ? privateParent : parent,
      );
      expect(spans.find((s) => s.name === 'chat ' + label)?.attributes).toMatchObject({
        'test.case.id': 'case-' + label,
        'evaluation.id': evaluationId,
        'gen_ai.request.model': label,
      });
    }
  });

  it.each([
    ['production-deployment', { provider: 'azure' }, 'other', 'azure'],
    ['anthropic/claude-sonnet-4-5', undefined, undefined, 'anthropic'],
    ['custom-deployment', undefined, 'litellm', 'litellm'],
    ['private-customer-deployment', undefined, undefined, undefined],
  ] as const)(
    'attributes generation model %s to its backend when known',
    async (name, model_config, provider, expected) => {
      const model = {
        provider,
        getResponse: () =>
          withGenerationSpan(
            async () => {
              throw new Error('Unavailable');
            },
            { data: { model: name, model_config } },
          ),
        getStreamedResponse: vi.fn(),
      };
      await expect(
        invoke('custom', link(), {
          otlpEndpoint: json,
          agent: { name: 'Custom', instructions: 'Help', model },
        }),
      ).rejects.toThrow('Unavailable');
      await flush();
      const spans = (await stored()).filter((s) => s.name === 'chat ' + name);
      expect(spans).toHaveLength(1);
      const { attributes } = spans[0];
      expect(attributes?.['gen_ai.provider.name']).toBe(expected);
      expect(attributes).not.toHaveProperty('trace.metadata.promptfoo.model_provider');
    },
  );
});
