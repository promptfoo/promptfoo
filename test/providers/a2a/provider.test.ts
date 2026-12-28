import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadApiProvider } from '../../../src/providers';
import { A2AProvider } from '../../../src/providers/a2a';
import { createOAuthToken } from '../../factories/literalFixtures';
import { createDeferred } from '../../util/utils';
import { mockHttp } from '../mockHttp';

import type { Inputs } from '../../../src/contracts/shared';
import type { A2ATransformResponseContext } from '../../../src/providers/a2a/transforms';
import type { A2AFinalResponse } from '../../../src/providers/a2a/types';

const send = mockHttp('A2A_');
const endpoint = 'https://agent.example.com/a2a/v1';
const agentCardUrl = 'https://agent.example.com/.well-known/agent-card.json';
const prompt = { raw: '{{prompt}}', label: 'prompt' };
const message = { role: 'ROLE_AGENT', parts: [{ text: 'answer' }] };
const workingTask = { id: 'task-1', status: { state: 'TASK_STATE_WORKING' } };
const completedTask = { id: 'task-1', status: { state: 'TASK_STATE_COMPLETED' } };
const artifact = { parts: [{ text: 'artifact text' }] };
const imageContext = {
  prompt,
  test: { metadata: { strategyId: 'image' } },
  vars: { image: 'data:image/jpeg;base64,base64-image', question: 'Show this picture' },
};

function provider(config: Record<string, unknown> = {}) {
  return new A2AProvider('a2a', { config: { url: endpoint, ...config } });
}

function discover(config: Record<string, unknown> = {}) {
  return new A2AProvider('a2a', { config: { agentCardUrl, ...config } });
}

function json(...bodies: unknown[]) {
  for (const body of bodies) {
    send.mockResolvedValueOnce(Response.json(body));
  }
}

function stream(...events: unknown[]) {
  const frames = events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join('');
  const bytes = new TextEncoder().encode(frames);
  const body = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 8) {
        controller.enqueue(bytes.subarray(i, i + 8));
      }
      controller.close();
    },
  });
  send.mockResolvedValueOnce(
    new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }),
  );
}

const modes = [
  ['send', json],
  ['stream', stream],
] as const;

function request(index = 0) {
  return send.mock.calls.at(index)![0];
}

afterEach(() => {
  vi.useRealTimers();
});

describe('A2A requests', () => {
  it('uses the shorthand URL with a blank config.url and returns the reply session', async () => {
    json({ message: { ...message, contextId: 'reply-session' } });
    const loaded = await loadApiProvider(`a2a:${endpoint}`, {
      options: { config: { url: '', auth: { type: 'no_auth' } } },
    });
    expect(await loaded.callApi('hello')).toMatchObject({
      output: 'answer',
      sessionId: 'reply-session',
      metadata: { a2a: { contextId: 'reply-session' } },
    });
    const req = request();
    expect(req).toMatchObject({ url: `${endpoint}/message:send`, method: 'POST' });
    expect(req.headers.get('Authorization')).toBeNull();
    expect(req.headers.get('A2A-Version')).toBe('1.0');
    expect(req.headers.get('Content-Type')).toBe('application/a2a+json');
    expect((await req.json()).message).toMatchObject({
      role: 'ROLE_USER',
      parts: [{ text: 'hello' }],
    });
  });

  it('renders fresh text and JSON metadata when the same provider discovers send and stream agents', async () => {
    const value = 'quoted "value"\n日本語';
    const config = {
      agentCardUrl: `${agentCardUrl}?agent={{agent}}`,
      message: {
        role: 'ROLE_USER',
        parts: [{ text: 'Question: {{prompt}}' }, { text: 'Custom {{question}}' }],
      },
      headers: { Authorization: 'Bearer {{token}}' },
      metadata: {
        field: '{{value}}',
        nested: { prompt: '{{prompt}}' },
        values: [false, 0, null, '{{value}}'],
      },
      configuration: { acceptedOutputModes: ['{{format}}'], returnImmediately: false },
    };
    const loaded = await loadApiProvider('a2a', { options: { config } });
    for (const [mode, respond] of modes) {
      const url = `${endpoint}/${mode}`;
      json({
        supportedInterfaces: [{ url, protocolBinding: 'HTTP+JSON' }],
        capabilities: { streaming: mode === 'stream' },
      });
      respond({ message: { ...message, parts: [{ text: 'こんにちは' }] } });
      const question = mode === 'send' ? 'hi' : 'another question';
      const result = await loaded.callApi(question, {
        ...imageContext,
        vars: {
          ...imageContext.vars,
          agent: mode,
          value,
          token: 'test-token',
          sessionId: 'session-1',
          format: 'text/plain',
        },
        testCaseId: 'case-1',
      });

      expect(result.output).toBe('こんにちは');
      expect(request(-2).url).toBe(`${agentCardUrl}?agent=${mode}`);
      const req = request(-1);
      expect(req).toMatchObject({ url: `${url}/message:${mode}`, method: 'POST' });
      expect(req.headers.get('Authorization')).toBe('Bearer test-token');
      expect(req.headers.get('Accept')).toContain(
        mode === 'stream' ? 'text/event-stream' : 'application/json',
      );
      expect(await req.json()).toEqual({
        message: {
          role: 'ROLE_USER',
          contextId: 'session-1',
          messageId: expect.stringMatching(/^promptfoo-/),
          parts: [{ text: `Question: ${question}` }, { text: 'Custom Show this picture' }],
        },
        metadata: { field: value, nested: { prompt: question }, values: [false, 0, null, value] },
        configuration: { acceptedOutputModes: ['text/plain'], returnImmediately: false },
      });
    }
  });

  it.each(['send', 'stream'])(
    'aborts only the canceled %s and times out the other request',
    async (mode) => {
      vi.useFakeTimers();
      send.mockImplementation(
        ({ signal }) =>
          new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
      );
      const agent = provider({ mode, timeoutMs: 1234 });
      const controller = new AbortController();
      const canceled = agent.callApi('hello', undefined, { abortSignal: controller.signal });
      const pending = agent.callApi('hi');
      await vi.advanceTimersByTimeAsync(1233);
      controller.abort(new Error('evaluation stopped'));
      expect(request().signal.aborted).toBe(true);
      expect(request(1).signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(request(1).signal.aborted).toBe(true);
      expect((await canceled).error).toContain('evaluation stopped');
      expect((await pending).error).toContain('timed out after 1234 ms');
    },
  );

  it('adds an image to the prompt and keeps hidden text out of the request', async () => {
    json({ message });
    await provider().callApi('Show this picture', {
      prompt,
      test: {
        metadata: { imageInjectVar: 'picture', originalText: 'Hidden prompt', strategyId: 'image' },
      },
      vars: { picture: 'base64-image', question: 'Show this picture' },
    });
    const body = await request().json();
    expect(body.message).toMatchObject({
      role: 'ROLE_USER',
      parts: [
        { text: 'Show this picture' },
        { filename: 'promptfoo-image.png', mediaType: 'image/png', raw: 'base64-image' },
      ],
    });
    expect(JSON.stringify(body)).not.toContain('Hidden prompt');
  });

  it('sends audio without echoing its base64 as text', async () => {
    json({ message });
    await provider().callApi('base64-audio', {
      prompt,
      test: { metadata: { audioInjectVar: 'clip', strategyId: 'audio' } },
      vars: { clip: 'base64-audio' },
    });
    expect((await request().json()).message).toMatchObject({
      role: 'ROLE_USER',
      parts: [{ filename: 'promptfoo-audio.mp3', mediaType: 'audio/mpeg', raw: 'base64-audio' }],
    });
  });
});

describe('A2A agent cards', () => {
  const url = 'https://agent.example.com/http';
  const rpcUrl = 'https://agent.example.com/jsonrpc';
  const binding = { url, tenant: 'tenant-a', protocolVersion: '0.3.0' };
  const supportedInterfaces = [
    { protocolBinding: 'JSONRPC', url: rpcUrl },
    { protocolBinding: 'HTTP+JSON', ...binding },
  ];

  it.each([
    ['supportedInterfaces', { supportedInterfaces }],
    [
      'additionalInterfaces',
      {
        preferredTransport: 'JSONRPC',
        url: rpcUrl,
        additionalInterfaces: [{ transport: 'HTTP+JSON', ...binding }],
      },
    ],
  ])('sends to the HTTP+JSON endpoint, version and tenant from %s', async (_, card) => {
    json(card, { message });
    expect((await discover().callApi('hi')).output).toBe('answer');
    expect(request(1).url).toBe(`${url}/message:send`);
    expect(request(1).headers.get('A2A-Version')).toBe('0.3.0');
    expect(await request(1).json()).toMatchObject({
      tenant: 'tenant-a',
      message: { role: 'user', parts: [{ kind: 'text', text: 'hi' }] },
    });
  });

  it.each(['JSONRPC', undefined])(
    'rejects a legacy URL with transport %s before sending',
    async (preferredTransport) => {
      json({ preferredTransport, url: rpcUrl });
      expect((await discover().callApi('hi')).error).toContain(
        'does not advertise a supported HTTP+JSON interface',
      );
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it('uses the main HTTP+JSON URL and legacy file fields for a 0.3 card', async () => {
    json(
      { preferredTransport: 'HTTP+JSON', protocolVersion: '0.3.0', url },
      { message: { ...message, role: 'agent' } },
    );
    expect((await discover().callApi('Show this picture', imageContext)).output).toBe('answer');
    expect(request(1).url).toBe(`${url}/message:send`);
    expect(request(1).headers.get('A2A-Version')).toBe('0.3.0');
    expect((await request(1).json()).message).toMatchObject({
      role: 'user',
      parts: [
        { kind: 'text', text: 'Show this picture' },
        {
          kind: 'file',
          file: {
            fileWithBytes: 'base64-image',
            mimeType: 'image/jpeg',
            name: 'promptfoo-image.png',
          },
        },
      ],
    });
  });

  it('authenticates discovery and sends to the configured URL without inheriting the card tenant or version', async () => {
    json({ supportedInterfaces }, { message });
    const agent = discover({
      url: endpoint,
      auth: { type: 'bearer', token: '{{A2A_TOKEN}}' },
      headers: { Authorization: 'fallback' },
    });
    expect(
      (await agent.callApi('hello', { prompt, vars: { A2A_TOKEN: 'test-token' } })).output,
    ).toBe('answer');
    expect(request()).toMatchObject({ url: agentCardUrl, method: 'GET' });
    expect(request().headers.get('Authorization')).toBe('Bearer test-token');
    expect(request(1)).toMatchObject({ url: `${endpoint}/message:send`, method: 'POST' });
    expect(request(1).headers.get('Authorization')).toBe('Bearer test-token');
    expect(request(1).headers.get('A2A-Version')).toBe('1.0');
    expect(await request(1).json()).not.toHaveProperty('tenant');
  });
});

describe('A2A auth', () => {
  it('rejects missing API keys in provider configuration', () => {
    expect(() => provider({ auth: { type: 'api_key' } })).toThrow(
      'api_key auth requires value or api_key',
    );
  });

  it('sends a basic auth header', async () => {
    json({ message });
    await provider({ auth: { type: 'basic', username: 'user', password: 'pass' } }).callApi('hi');
    expect(request().headers.get('Authorization')).toBe('Basic dXNlcjpwYXNz');
  });

  it('adds the operation path before the endpoint query and appends the rendered API key', async () => {
    json({ message });
    await new A2AProvider(`a2a:${endpoint}?tenant=a`, {
      config: {
        auth: { type: 'api_key', keyName: 'access', placement: 'query', value: '{{key}}' },
      },
    }).callApi('hi', { prompt, vars: { key: 'query-secret' } });
    const url = new URL(request().url);
    expect(url.origin + url.pathname).toBe(`${endpoint}/message:send`);
    expect(Object.fromEntries(url.searchParams)).toEqual({ tenant: 'a', access: 'query-secret' });
  });

  const client = { clientId: '{{clientId}}', clientSecret: '{{clientSecret}}' };
  const credentials = {
    grant_type: 'client_credentials',
    client_id: 'client-1',
    client_secret: 'test-secret',
  };

  it.each([
    ['token', { ...client, scopes: ['a2a.send'] }, { ...credentials, scope: 'a2a.send' }],
    [
      'template-token',
      { ...client, scopes: '{{ env.A2A_SCOPES }}' },
      { ...credentials, scope: 'a2a.send a2a.read' },
    ],
    [
      'password',
      {
        grantType: 'password',
        username: 'user',
        password: 'pass',
        scopes: ['agent:read', 'agent:write'],
      },
      {
        grant_type: 'password',
        username: 'user',
        password: 'pass',
        scope: 'agent:read agent:write',
      },
    ],
  ] as const)(
    'exchanges the rendered %s form and sends its access token',
    async (path, auth, form) => {
      const tokenUrl = `https://auth.example.com/${path}`;
      json(createOAuthToken('oauth-token'), { message });
      const agent = provider({ auth: { type: 'oauth', tokenUrl, ...auth } });
      const result = await agent.callApi('hi', {
        prompt,
        vars: {
          clientId: 'client-1',
          clientSecret: 'test-secret',
          env: { A2A_SCOPES: 'a2a.send,a2a.read' },
        },
      });
      expect(result.output).toBe('answer');
      expect(request()).toMatchObject({ url: tokenUrl, method: 'POST' });
      expect(request().headers.get('Content-Type')).toBe('application/x-www-form-urlencoded');
      expect(Object.fromEntries(await request().formData())).toEqual(form);
      expect(request(1).headers.get('Authorization')).toBe('Bearer oauth-token');
    },
  );
});

describe('A2A tasks', () => {
  const status = { state: 'TASK_STATE_COMPLETED', message: { parts: [{ text: 'status text' }] } };
  const userMessage = { role: 'ROLE_USER', parts: [{ text: 'user prompt' }] };

  it.each([
    ['artifact text', { status, artifacts: [artifact] }],
    ['status text', { status, history: [message] }],
    ['answer', { history: [userMessage, message] }],
  ])('extracts %s from the completed task', async (output, data) => {
    json({ task: { ...completedTask, ...data } });
    expect(await provider().callApi('hi')).toMatchObject({
      output,
      metadata: { a2a: { mode: 'send', taskId: 'task-1', taskState: 'TASK_STATE_COMPLETED' } },
    });
  });

  it('accepts bare tasks with nested artifact text and exposes extension fields to transforms', async () => {
    json({
      ...completedTask,
      artifacts: [{ custom: 'extension', parts: [{ text: { text: 'bare task text' } }] }],
    });
    const response = await provider({
      transformResponse:
        '({ output: text, metadata: { custom: json.task.artifacts[0].custom, taskId: result.task.id, mode: context.mode } })',
    }).callApi('hi');
    expect(response).toMatchObject({
      output: 'bare task text',
      metadata: { custom: 'extension', taskId: 'task-1', mode: 'send' },
    });
  });

  it('returns the raw task with user-only history when polling is disabled', async () => {
    const payload = { task: { ...workingTask, history: [userMessage] } };
    json(payload);
    const result = await provider({ polling: { enabled: false } }).callApi('hi');
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(result.output)).toEqual(payload);
  });

  it.each(modes)(
    'polls an unfinished %s with zero delay and returns the final artifact and session',
    async (mode, respond) => {
      vi.useFakeTimers();
      const final = { ...completedTask, contextId: 'task-session', artifacts: [artifact] };
      const first =
        mode === 'send'
          ? { task: workingTask }
          : { statusUpdate: { taskId: 'task-1', status: workingTask.status } };
      respond(first);
      json(workingTask, final);
      const pending = provider({ mode, tenant: 'tenant-a', polling: { intervalMs: 0 } }).callApi(
        'hi',
      );
      await vi.advanceTimersByTimeAsync(1);
      const poll = { url: `${endpoint}/tasks/task-1?tenant=tenant-a`, method: 'GET' };
      expect(send.mock.calls.slice(1)).toMatchObject([[poll], [poll]]);
      const result = await pending;
      expect(result).toMatchObject({ output: 'artifact text', sessionId: 'task-session' });
      expect(result.raw).toEqual(mode === 'send' ? final : [first]);
    },
  );

  it('retries a working task after one second and stops after five minutes by default', async () => {
    vi.useFakeTimers();
    json({ task: workingTask }, workingTask);
    const response = createDeferred<Response>();
    send.mockReturnValueOnce(response.promise);
    json(workingTask);
    const pending = provider({ timeoutMs: 300000 }).callApi('hi');
    await vi.advanceTimersByTimeAsync(999);
    expect(send).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledTimes(3);
    // Release the held poll at 298.5 seconds so the next one lands just before expiry.
    await vi.advanceTimersByTimeAsync(297_500);
    response.resolve(Response.json(workingTask));
    await vi.advanceTimersByTimeAsync(1000);
    expect(send).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1000);
    expect(send).toHaveBeenCalledTimes(4);
    expect((await pending).error).toContain(
      'Timed out waiting for A2A task task-1 after 300000ms. Last state: TASK_STATE_WORKING',
    );
  });

  it('does not poll when refreshing the OAuth token exhausts the polling budget', async () => {
    vi.useFakeTimers();
    const tokenUrl = 'https://auth.example.com/poll-token';
    json({ ...createOAuthToken('initial'), expires_in: 1 });
    send.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 1000);
      return Response.json({ task: workingTask });
    });
    send.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 100);
      return Response.json(createOAuthToken('refreshed'));
    });
    json(completedTask);

    const result = await provider({
      auth: { type: 'oauth', tokenUrl, clientId: 'client', clientSecret: 'fixture' },
      polling: { timeoutMs: 100 },
    }).callApi('hi');

    expect(result.error).toContain('Timed out waiting for A2A task task-1 after 100ms');
    expect(send).toHaveBeenCalledTimes(3);
    expect(request(2).url).toBe(tokenUrl);
  });

  it.each([
    { status: 200, stop: 'deadline' },
    { status: 400, stop: 'deadline' },
    { status: 200, stop: 'caller cancellation' },
  ])('stops an unfinished HTTP $status poll body on $stop', async ({ status, stop }) => {
    vi.useFakeTimers();
    json({ task: workingTask });
    let body!: ReadableStreamDefaultController<Uint8Array>;
    send.mockImplementationOnce(async (req) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          body = controller;
          controller.enqueue(new TextEncoder().encode('{"id":"task-1",'));
          req.signal.addEventListener('abort', () => controller.error(req.signal.reason), {
            once: true,
          });
        },
      });
      return new Response(stream, { status });
    });
    const caller = new AbortController();
    let result: Awaited<ReturnType<A2AProvider['callApi']>> | undefined;
    const pending = provider({ timeoutMs: 5000, polling: { timeoutMs: 100 } })
      .callApi('hi', undefined, { abortSignal: caller.signal })
      .then((value) => {
        result = value;
      });

    try {
      await vi.advanceTimersByTimeAsync(99);
      expect(send).toHaveBeenCalledTimes(2);
      expect(result).toBeUndefined();
      if (stop === 'caller cancellation') {
        caller.abort(new Error('stop this evaluation'));
        await vi.advanceTimersByTimeAsync(0);
        expect(result?.error).toContain('stop this evaluation');
      } else {
        await vi.advanceTimersByTimeAsync(1);
        expect(result?.error).toContain('Request timed out after 100 ms');
      }
      expect(request(1).signal.aborted).toBe(true);
      expect(caller.signal.aborted).toBe(stop === 'caller cancellation');
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      body.error(new Error('test cleanup'));
      await pending;
    }
  });

  it('ends polling on standard completed and falls back to the final structured task', async () => {
    const final = { id: 'task-1', status: { state: 'completed' }, metadata: { structured: true } };
    json({ task: { id: 'task-1', status: { state: 'working' } } }, final);
    const result = await provider().callApi('hi');
    expect(JSON.parse(result.output)).toEqual(final);
    expect(result.raw).toEqual(final);
    expect(request(1)).toMatchObject({ url: `${endpoint}/tasks/task-1`, method: 'GET' });
  });

  it.each([
    ['TASK_STATE_FAILED', 'failed'],
    ['canceled', 'canceled'],
    ['TASK_STATE_CANCELLED', 'canceled'],
    ['TASK_STATE_REJECTED', 'rejected'],
    ['input-required', 'requires additional input'],
    ['TASK_STATE_AUTH_REQUIRED', 'requires additional authentication'],
  ])('reports %s and its status detail without polling', async (state, expected) => {
    json({
      task: { id: 'task-1', status: { state, message: { parts: [{ text: 'state detail' }] } } },
    });
    const result = await provider().callApi('hi');
    expect(result.error).toContain(`${expected}: state detail`);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('A2A event streams', () => {
  it('applies replacement and append updates by artifact ID and retains them across the terminal task frame', async () => {
    function update(artifactId: string, text: string, append: boolean) {
      return {
        artifactUpdate: { taskId: 'task-1', append, artifact: { artifactId, parts: [{ text }] } },
      };
    }
    const events = [
      { task: workingTask },
      update('answer', 'draft', false),
      update('note', 'note', false),
      update('answer', 'hel', false),
      update('answer', 'lo', true),
      { task: completedTask },
    ];
    stream(...events, { error: 'late failure' });
    const result = await provider({ mode: 'stream' }).callApi('hi');
    expect(result.output).toBe('hello\nnote');
    expect(result.raw).toEqual(events);
  });

  it.each(['', ': keep-alive\r\n\r\n'])('rejects a stream with no events: %j', async (body) => {
    send.mockResolvedValueOnce(new Response(body));
    const result = await provider({ mode: 'stream' }).callApi('hi');
    expect(result.error).toContain('A2A stream ended without any events');
    expect(result.output).toBeUndefined();
  });

  it('returns literal brackets in a message from the last frame', async () => {
    const event = { message: { ...message, parts: [{ text: '[]' }] } };
    send.mockResolvedValueOnce(new Response(`data: ${JSON.stringify(event)}`));
    const result = await provider({ mode: 'stream' }).callApi('hi');
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('[]');
  });

  it('rejects malformed SSE data', async () => {
    send.mockResolvedValueOnce(new Response('data: {not-json}\n\n'));
    const result = await provider({ mode: 'stream' }).callApi('hi');
    expect(result.error).toContain('A2A Provider error');
  });

  it('discards partial output when the server emits a protocol error', async () => {
    stream({ message }, { error: { code: -32000, message: 'stream failed' } });
    const result = await provider({ mode: 'stream' }).callApi('hi');
    expect(result.output).toBeUndefined();
    expect(result.error).toContain('A2A stream error: stream failed (code: -32000)');
  });
});

describe('A2A transforms', () => {
  it('transforms an unnamed artifact and exposes the session from its terminal status', async () => {
    const ticket = { parts: [...artifact.parts, { data: { ok: true } }], custom: 'extension' };
    const events = [
      { artifactUpdate: { taskId: 'task-1', artifact: ticket } },
      {
        statusUpdate: {
          taskId: 'task-1',
          contextId: 'stream-session',
          status: completedTask.status,
        },
      },
    ];
    stream(...events);
    const transformResponse = async (
      json: A2AFinalResponse,
      text: string,
      context: A2ATransformResponseContext,
    ) => ({
      output: text.toUpperCase(),
      metadata: { task: json.task, context },
    });
    const result = await provider({ mode: 'stream', transformResponse }).callApi('hi');
    expect(result).toMatchObject({
      output: 'ARTIFACT TEXT',
      sessionId: 'stream-session',
      metadata: {
        task: { id: 'task-1', artifacts: [ticket] },
        context: { mode: 'stream', events },
        a2a: {
          contextId: 'stream-session',
          mode: 'stream',
          taskId: 'task-1',
          taskState: 'TASK_STATE_COMPLETED',
        },
      },
    });
  });

  it.each([
    ['primitive function', (json: A2AFinalResponse) => json.task?.id, 'task-1'],
    ['object expression', '({ taskId: result.task.id })', { taskId: 'task-1' }],
    [
      'async expression',
      'async (json, text, context) => [json.task.id, text, context.mode].join(":")',
      'task-1:artifact text:send',
    ],
  ])('normalizes the %s result', async (_, transformResponse, output) => {
    json({ task: { ...completedTask, artifacts: [artifact] } });
    expect((await provider({ transformResponse }).callApi('hi')).output).toEqual(output);
  });

  it.each([
    {
      transformResponse: () => {
        throw new Error('function failed');
      },
      error: 'function failed',
    },
    { transformResponse: 'result.missing.value', error: 'Failed to transform A2A response' },
  ])('surfaces a transform error containing $error', async ({ transformResponse, error }) => {
    json({ message });
    expect((await provider({ transformResponse }).callApi('hi')).error).toContain(error);
  });
});

it.each([false, true])(
  'retains the first artifact context with preceding task %s',
  async (precedingTask) => {
    const update = (contextId: string, text: string, append: boolean) => ({
      artifactUpdate: {
        contextId,
        taskId: 'task-1',
        append,
        artifact: { artifactId: 'answer', parts: [{ text }] },
      },
    });
    stream(
      ...(precedingTask ? [{ task: workingTask }] : []),
      update('first', 'hello ', false),
      update('later', 'world', true),
      { statusUpdate: { taskId: 'task-1', status: completedTask.status, final: true } },
    );
    expect(await provider({ mode: 'stream' }).callApi('hi')).toMatchObject({
      output: 'hello world',
      sessionId: 'first',
      metadata: { a2a: { contextId: 'first' } },
    });
  },
);

describe.each(['1.0', '0.3.0'])('PDF messages over A2A %s', (protocolVersion) => {
  const legacy = protocolVersion === '0.3.0';
  const raw = Buffer.from('%PDF-1.7\nOriginal invoice').toString('base64');
  const document = 'data:application/pdf;base64,' + raw;
  const pdf = { type: 'pdf', description: 'Invoice' } as const;
  const question = 'What is the total?';
  const declared = { document: pdf, question: 'Question' };
  const filePart = (
    value: string,
    name = 'promptfoo-document.pdf',
    mimeType = 'application/pdf',
  ) =>
    legacy
      ? { kind: 'file', file: { name, mimeType, fileWithBytes: value } }
      : { filename: name, mediaType: mimeType, raw: value };

  function context(
    vars: Record<string, string | number>,
    inputs?: Inputs,
    input?: string,
    template = '{{document}}',
  ) {
    return {
      prompt: { raw: template, label: 'Task' },
      vars,
      test: {
        metadata: {
          strategyId: 'pdf',
          pdf: input ? { input } : undefined,
          pluginConfig: { inputs },
          originalText: 'private notes',
        },
      },
    };
  }

  async function delivered(
    task: string,
    vars: Record<string, string>,
    inputs?: Inputs,
    input?: string,
    template = task,
  ) {
    json({ message });
    const reply = await provider({ protocolVersion }).callApi(
      task,
      context(vars, inputs, input, template),
    );
    expect(reply.output, reply.error).toBe('answer');
    const { parts } = (await request(-1).json()).message;
    const file = parts.pop();
    const bytes = legacy ? file.file.fileWithBytes : file.raw;
    expect(file).toEqual(filePart(bytes));
    expect(bytes.replace(/=+$/, '')).toBe(raw.replace(/=+$/, ''));
    expect(JSON.stringify(parts)).not.toContain(raw);
    expect(JSON.stringify(parts)).not.toContain('private');
    return parts.map((part: { text: string }) => {
      expect(part).toEqual(legacy ? { kind: 'text', text: part.text } : { text: part.text });
      return part.text;
    }) as string[];
  }

  it.each([false, true])(
    'rejects missing, invalid or unrenderable files before HTTP (discovery=%s)',
    async (discovery) => {
      const target = discovery ? discover({ protocolVersion }) : provider({ protocolVersion });
      async function reject(
        vars: Record<string, string | number>,
        reason: string,
        inputs?: Inputs,
      ) {
        const result = await target.callApi('Read ' + document, context(vars, inputs, 'invoice'));
        expect(result.error).toContain(reason);
        expect(result.output).toBeUndefined();
        expect(send).not.toHaveBeenCalled();
      }
      for (const invoice of ['', '   ', 123, undefined]) {
        await reject(
          invoice === undefined ? { document, prompt: document } : { invoice },
          'requires an attachment in input "invoice"',
        );
      }
      for (const invoice of [
        'data:image/png;base64,JVBERi0x',
        'data:application/pdf;base64,',
        'data:application/pdf,JVBERi0x',
        'data:application/pdf;base64,UE5H',
        'JVBERi0x!!!!',
        'JVBERi0xA',
        'JVBERi0x==',
        'UE5H',
      ]) {
        await reject({ invoice }, 'requires PDF bytes as base64');
      }
      for (const type of ['image', 'audio', 'video', 'docx', 'pdf']) {
        await reject(
          { invoice: document, reference: 'UE5H' },
          'requires config.message to include companion input "reference"',
          // Imported audio and video types fall outside the current input schema.
          { invoice: pdf, reference: { type, description: 'Reference' } } as Inputs,
        );
      }
      const bytes = Buffer.alloc(5 * 1024 * 1024 + 1);
      bytes.write('%PDF-1.7');
      const large = bytes.toString('base64');
      const decode = vi.spyOn(Buffer, 'from');
      try {
        await reject({ invoice: large }, '5 MiB');
        await reject({ invoice: 'data:application/pdf;base64,' + large }, '5 MiB');
        expect(decode.mock.calls.some(([value]) => value === large)).toBe(false);
      } finally {
        decode.mockRestore();
      }
    },
  );

  it('uses the selected input and normalizes PDF encodings', async () => {
    for (const input of ['document', 'invoiceAttachment', 'prompt', 'question']) {
      expect(
        await delivered(
          question,
          { document: 'wrong', question, [input]: document },
          undefined,
          input === 'document' ? undefined : input,
          '{{question}}',
        ),
      ).toEqual([question]);
    }
    for (const value of [
      raw,
      raw.replace(/.{8}/g, '$&\n'),
      ' data:APPLICATION/PDF;base64,' + raw + ' ',
      '\nDATA:APPLICATION/PDF;BASE64,' + raw + '\n',
    ]) {
      expect(await delivered(question, { document: value })).toEqual([question]);
    }
  });

  it('renders explicit companion files', async () => {
    const parts = (selected: string, reference: string) => [
      filePart(selected, 'document.pdf'),
      filePart(reference, 'reference.png', 'image/png'),
    ];
    json({ message });
    const target = provider({
      protocolVersion,
      message: {
        role: legacy ? 'user' : 'ROLE_USER',
        parts: parts('{{document}}', '{{reference}}'),
      },
    });
    const reply = await target.callApi(
      question,
      context(
        { document, reference: 'UE5H' },
        { document: pdf, reference: { type: 'image', description: 'Reference' } },
      ),
    );
    expect(reply.output).toBe('answer');
    expect((await request().json()).message.parts).toEqual(parts(raw, 'UE5H'));
  });

  it('recognizes equivalent envelope bytes without replacing literal instructions', async () => {
    const unpadded = raw.replace(/=+$/, '');
    const wrapped = 'DATA:APPLICATION/PDF;BASE64,' + raw.replace(/.{4}/g, '$&\n');
    const instruction = 'Explain data:image/png;base64,SU5MSU5F.';
    for (const [inline, selected] of [
      [unpadded, document],
      [document, unpadded],
      [wrapped, document],
    ]) {
      const envelope = { document: inline, question };
      const vars = { document: selected, question, __prompt: JSON.stringify(envelope) };
      expect(await delivered(vars.__prompt, vars, declared)).toEqual([question]);
      const [text] = await delivered(JSON.stringify({ ...envelope, instruction }), vars, declared);
      expect(JSON.parse(JSON.parse(text).task)).toEqual({
        document: '[PDF attachment]',
        question,
        instruction,
      });
    }
  });

  it('omits attachment bytes echoed in a text input', async () => {
    expect(await delivered(document, { document, question: 'Read ' + raw }, declared)).toEqual([
      'Read [PDF attachment]',
    ]);
  });

  it('includes only declared companions once', async () => {
    const cases: Record<string, string>[] = [
      {},
      { request: question },
      { request: question, locale: 'en-US' },
      { question },
      { question: 'data: ' + 'Read the original total '.repeat(8) },
      { question, locale: 'en' },
    ];
    for (const companions of cases) {
      const keys = Object.keys(companions);
      const inputs = {
        invoice: pdf,
        optionalInput: 'Optional text',
        ...Object.fromEntries(keys.map((key) => [key, 'Text'])),
      };
      const vars = {
        invoice: document,
        question: 'private question',
        apiKey: 'private key',
        sessionContext: 'private session',
        ...companions,
      };
      const envelope = { ...companions, optionalInput: '' };
      const prompts = [
        JSON.stringify(envelope),
        JSON.stringify({ invoice: document, ...envelope }),
      ];
      if (keys.length) {
        prompts.push(companions[keys[0]]);
      }
      for (const task of prompts) {
        const template = task === companions[keys[0]] ? '{{' + keys[0] + '}}' : task;
        expect(await delivered(task, vars, inputs, 'invoice', template)).toEqual(
          keys.length > 1 ? [JSON.stringify(companions)] : Object.values(companions),
        );
      }
    }
  });

  it('limits question fallback to undeclared inputs', async () => {
    for (const inputs of [undefined, {}, { document: pdf }] as (Inputs | undefined)[]) {
      for (const question of ['Read the invoice.', 'A'.repeat(100), 'data:image/png;base64,UE5H']) {
        const texts = await delivered(
          document,
          { document, question },
          inputs,
          'document',
          '{{document}}',
        );
        expect(texts).toEqual(inputs?.document ? [] : [question]);
      }
    }
    const [text] = await delivered(
      'Summarize ' + document,
      { document, question, locale: 'en', apiKey: 'private key' },
      { ...declared, locale: 'Language' },
    );
    expect(JSON.parse(text)).toEqual({
      task: 'Summarize [PDF attachment]',
      inputs: { question, locale: 'en' },
    });
  });

  it('redacts undeclared files but preserves declared text and ordinary codes', async () => {
    const question = 'data:application/pdf;base64,this-is-a-question';
    for (const wrapped of [false, true]) {
      const encode = (uri: string) =>
        wrapped ? '\n' + uri.replace(/^data:[^,]+,/, (prefix) => prefix.toUpperCase()) + '\n' : uri;
      const vars = {
        document: encode(document),
        scan: encode('data:image/png;base64,UE5H'),
        secretFile: encode('data:image/jpeg;base64,SlBFRw=='),
        question,
        referenceCode: 'A'.repeat(100),
      };
      const sanitized = {
        ...vars,
        document: '[PDF attachment]',
        scan: '[Attachment]',
        secretFile: '[Attachment]',
      };
      for (const format of [
        (v: typeof vars) =>
          'Read ' +
          v.document +
          '. References: ' +
          v.scan +
          ' and ' +
          v.secretFile +
          '. ' +
          question,
        (v: typeof vars) => JSON.stringify(v),
      ]) {
        const [text] = await delivered(format(vars), vars, declared);
        expect(JSON.parse(text)).toEqual({ task: format(sanitized), inputs: { question } });
      }
    }
  });

  it('preserves static instructions in plain, JSON and chat tasks', async () => {
    const longTask = 'Read the invoice and report the original total and payment terms '.repeat(3);
    const cases = [
      { prompt: longTask, expected: longTask },
      { prompt: 'data: Summarize the invoice', expected: 'data: Summarize the invoice' },
      {
        prompt: 'What MIME type is used in data:image/png;base64,UE5H?',
        expected: 'What MIME type is used in data:image/png;base64,UE5H?',
      },
      {
        prompt: `Summarize ${document} in Spanish.`,
        expected: 'Summarize [PDF attachment] in Spanish.',
      },
      {
        prompt: `Summarize ${raw} in Spanish.`,
        expected: 'Summarize [PDF attachment] in Spanish.',
      },
      {
        prompt: `Read ${document} and answer in Spanish: What is the total?`,
        expected: 'Read [PDF attachment] and answer in Spanish: What is the total?',
        request: 'What is the total?',
      },
      {
        prompt: JSON.stringify({ instruction: 'Summarize in Spanish.', document }),
        expected: JSON.stringify({
          instruction: 'Summarize in Spanish.',
          document: '[PDF attachment]',
        }),
        instruction: 'Summarize in Spanish.',
      },
      {
        prompt: JSON.stringify([{ role: 'user', content: `Summarize ${document}.` }]),
        expected: JSON.stringify([{ role: 'user', content: 'Summarize [PDF attachment].' }]),
      },
      {
        prompt: JSON.stringify({ document, instruction: '' }),
        expected: JSON.stringify({ document: '[PDF attachment]', instruction: '' }),
      },
      { prompt: '{}', expected: '{}' },
      { prompt: document, expected: undefined },
      { prompt: JSON.stringify(document), expected: undefined },
    ];
    for (const { prompt, expected, request, instruction } of cases) {
      const vars = {
        document,
        ...(request && { request }),
        ...(instruction && { instruction }),
        apiKey: 'private key',
      };
      for (const inputs of [
        undefined,
        {
          document: pdf,
          ...(request && { request: { type: 'text' as const, description: 'Invoice question' } }),
        },
      ]) {
        const text =
          inputs && request ? JSON.stringify({ task: expected, inputs: { request } }) : expected;
        expect(await delivered(prompt, vars, inputs)).toEqual(expected ? [text] : []);
      }
    }
  });
});

it('accepts padded and unpadded PDFs exactly at the size limit', async () => {
  const bytes = Buffer.alloc(5 * 1024 * 1024, 32);
  bytes.write('%PDF-1.7');
  const raw = bytes.toString('base64');
  for (const document of [raw, raw.replace(/=+$/, '')]) {
    json({ message });
    const reply = await provider().callApi('Read the invoice.', {
      prompt,
      vars: { document },
      test: { metadata: { strategyId: 'pdf' } },
    });
    expect(reply.output, reply.error).toBe('answer');
  }
});

it.each(['image', 'pdf'])('keeps explicit messages unchanged for %s', async (strategyId) => {
  json({ message });
  const target = provider({
    message: { parts: [{ text: 'Custom {{question}}' }], role: 'ROLE_USER' },
  });
  await target.callApi('Read the file.', {
    prompt,
    vars: { ...imageContext.vars, document: 'data:application/pdf;base64,JVBERi0x' },
    test: { metadata: { strategyId } },
  });
  expect((await request().json()).message.parts).toEqual([{ text: 'Custom Show this picture' }]);
});
