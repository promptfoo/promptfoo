import { afterEach, aroundEach, describe, expect, it, vi } from 'vitest';
import { getCache } from '../../../src/cache';
import logger from '../../../src/logger';
import { AzureAssistantProvider } from '../../../src/providers/azure/assistant';
import { isProviderResponseRateLimited } from '../../../src/scheduler/types';
import { createDeferred } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { withCompletedCache, withoutCache } from '../openai/shared';

import type { AzureAssistantOptions } from '../../../src/providers/azure/types';

const http = mockHttp('AZURE_');
const endpoint = { apiHost: 'models.example', apiKey: 'test-key' };
const thread = '/openai/threads/thread-123';
const run = thread + '/runs/run-123';
const submit = run + '/submit_tool_outputs';
const pending = { status: 'in_progress' };
const completed = { id: 'run-123', status: 'completed' };
const answer = '[Assistant] answer';

function ask(config: AzureAssistantOptions = {}, prompt = 'question') {
  const provider = new AzureAssistantProvider('writer', {
    config: { ...endpoint, retryOptions: { maxRetries: 0 }, ...config },
  });
  return provider.callApi(prompt);
}

function message(role: string, value: string, created_at = 0) {
  return { role, created_at, content: [{ type: 'text', text: { value } }] };
}

function failed(code: string, message: string) {
  return { status: 'failed', last_error: { code, message } };
}

function error(status: number, code: string, message = code, headers?: HeadersInit) {
  return Response.json({ error: { code, message } }, { status, headers });
}

function serveRun(
  statuses: object[] = [],
  messages: Response | object[] = [message('assistant', 'answer')],
  toolCalls: object[] = [],
) {
  const routes: Record<string, object> = {
    'POST /openai/threads': { id: 'thread-123' },
    ['POST ' + thread + '/messages']: {},
    ['POST ' + thread + '/runs']: { id: 'run-123', status: 'queued' },
    ['POST ' + submit]: {},
    ['GET ' + thread + '/messages']: messages instanceof Response ? messages : { data: messages },
    ['GET ' + run + '/steps']: {
      data: [{ type: 'tool_calls', step_details: { tool_calls: toolCalls } }],
    },
  };
  http.mockImplementation(async (request) => {
    const route = request.method + ' ' + new URL(request.url).pathname;
    const data = route === 'GET ' + run ? (statuses.shift() ?? completed) : routes[route];
    if (!data) {
      return error(400, 'unexpected_request', route);
    }
    return data instanceof Response ? data : Response.json(data);
  });
}

function requests(path: string, method = 'POST') {
  return http.mock.calls
    .map(([request]) => request)
    .filter((request) => request.method === method && new URL(request.url).pathname === path);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Azure assistant cache', () => {
  aroundEach(withCompletedCache);

  it('keeps the cached conversation out of the grading answer', async () => {
    serveRun([], [message('user', 'question'), message('assistant', 'answer')]);
    const provider = new AzureAssistantProvider('writer', { config: endpoint });
    const grading = { isGrading: true, prompt: { raw: 'question', label: 'grade' }, vars: {} };
    expect((await provider.callApi('question')).output).toContain('[User]');
    expect((await provider.callApi('question', grading)).output).toBe('answer');
  });

  it('recovers from a failed run and reuses the answer only for the same request', async () => {
    vi.useFakeTimers();
    serveRun([failed('server_error', 'offline'), pending, completed]);
    expect(await ask()).toEqual({ error: 'Thread run failed: server_error - offline' });
    const retry = ask();
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests('/openai/threads')).toHaveLength(2);
    expect(await retry).toEqual({ output: answer });
    http.mockClear();
    expect(await ask()).toEqual({ output: answer, cached: true });
    expect(http).not.toHaveBeenCalled();
    expect(await ask({}, 'different')).toEqual({ output: answer });
    expect(await ask({ instructions: 'summarize' })).toEqual({ output: answer });
    expect(await ask({ apiHost: 'other.example' })).toEqual({ output: answer });
    expect(await ask({ apiKey: 'other-key' })).toEqual({ output: answer });
    expect(requests('/openai/threads')).toHaveLength(4);
  });

  function askWithSchema(properties: Record<string, unknown>) {
    return ask(
      {
        apiKey: 'private-credential',
        instructions: 'private-instructions',
        tools: [
          {
            type: 'function',
            function: {
              name: 'forecast',
              description: 'Forecast weather',
              parameters: { type: 'object' },
            },
          },
        ],
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'canonical_response',
            strict: true,
            schema: {
              type: 'object',
              properties,
              required: Object.keys(properties).sort(),
              additionalProperties: false,
            },
          },
        },
      },
      'private-prompt',
    );
  }

  it('reuses a persisted answer for either schema order without logging private inputs', async () => {
    // Key and result written by c80f431f8 (#8883) with answer before confidence.
    const key =
      'azure_assistant:writer:7455aaa127e7f3654367d32af361ab1922008ac2f1a470ddfab36d790d5a6f3c';
    const output = '[Assistant] {"answer":"rain","confidence":0.9}';
    await getCache().set(key, { output });
    const debug = vi.spyOn(logger, 'debug');
    const answer = { type: 'string' };
    const confidence = { type: 'number' };
    expect(await askWithSchema({ answer, confidence })).toEqual({ output, cached: true });
    expect(await askWithSchema({ confidence, answer })).toEqual({ output, cached: true });
    expect(http).not.toHaveBeenCalled();
    expect(JSON.stringify(debug.mock.calls)).not.toContain('private');

    serveRun([], [message('assistant', '{"answer":"sun"}')]);
    expect(await askWithSchema({ answer })).toEqual({ output: '[Assistant] {"answer":"sun"}' });
    await expect(askWithSchema({ answer: { default: 1n } })).rejects.toThrow(
      'cannot be serialized',
    );
    expect(requests('/openai/threads')).toHaveLength(1);
  });
});

describe('Azure assistant errors', () => {
  aroundEach(withoutCache);
  const input = { flagged: true, flaggedInput: true, flaggedOutput: false };
  const output = { flagged: true, flaggedInput: false, flaggedOutput: true };
  const tools = { functionToolCallbacks: { lookup: async () => 'ok' } };

  it('rejects a missing endpoint before creating a thread', async () => {
    await expect(ask({ apiHost: undefined })).rejects.toThrow('Azure API host must be set');
    expect(http).not.toHaveBeenCalled();
  });

  it('honors a zero timeout and retry budget on a delayed thread request', async () => {
    vi.useFakeTimers();
    const started = createDeferred<void>();
    const late = createDeferred<Response>();
    http.mockImplementationOnce(() => {
      started.resolve();
      return late.promise;
    });
    const response = ask({ timeoutMs: 0 });
    await started.promise;
    await vi.advanceTimersByTimeAsync(0);
    late.resolve(error(400, 'late'));
    expect((await response).error).toContain('timed out after 0 ms');
    expect(http).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "Can't add messages to thread while a run is in progress",
      'Error in Azure Assistant API call',
    ],
    ['Rate limit reached', 'Rate limit exceeded'],
    ['Quota exceeded for daily tokens', 'Rate limit exceeded'],
    ['upstream HTTP 429', 'Rate limit exceeded'],
    ['Too many requests', 'Rate limit exceeded'],
    ['The model returned 429 tokens', 'Error in Azure Assistant API call'],
    ['Request ID: req-429-x', 'Error in Azure Assistant API call'],
    ['Service unavailable', 'Service error'],
    ['Bad gateway', 'Service error'],
    ['Gateway timeout', 'Service error'],
    ['Server is busy', 'Service error'],
    ['Sorry, something went wrong', 'Service error'],
  ])('reports a thread creation failure for %s', async (message, prefix) => {
    http.mockResolvedValueOnce(error(400, 'request_error', message));
    const result = await ask();
    expect(result.error).toContain(prefix + ': API error: 400');
    expect(result.error).toContain(message);
  });

  it.each([
    ['content_filter', 'blocked prompt', input],
    ['request_error', 'guardrail violation in response', output],
    ['request_error', 'Content filter blocked this response to the prompt', input],
    ['request_error', 'content_filter triggered', output],
    ['request_error', 'inappropriate content detected', output],
    ['request_error', 'safety guidelines violation', output],
  ])('recognizes filtering at thread creation from %s (%s)', async (code, message, guardrails) => {
    http.mockResolvedValueOnce(error(400, code, message));
    const result = await ask();
    expect(result.guardrails).toEqual(guardrails);
    expect(result.output).toMatch(/filtered.*Azure OpenAI/);
  });

  it.each([
    ['content_filter', 'blocked', {}, output],
    ['policy_violation', 'The response was filtered due to policy', {}, output],
    ['content_filter', 'input was blocked', tools, input],
  ] as const)('recognizes a failed run for %s (%s)', async (code, message, config, guardrails) => {
    serveRun([failed(code, message)]);
    expect((await ask(config)).guardrails).toEqual(guardrails);
  });

  it('recognizes output filtering after submitting a tool result', async () => {
    vi.useFakeTimers();
    serveRun([required('lookup'), failed('content_filter', 'Tool execution blocked')]);
    const result = ask(tools);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await result).guardrails).toEqual(output);
    expect(requests(submit)).toHaveLength(1);
  });

  it('reports a rate limit without inventing a deadline', async () => {
    http.mockResolvedValueOnce(
      error(429, 'rate_limit_exceeded', 'busy', {
        'retry-after-ms': 'Infinity',
        'x-ratelimit-reset-requests': 'unknown',
      }),
    );
    const result = await ask();
    expect(result.metadata?.rateLimitKind).toBe('rate_limit');
    expect(result.error).not.toMatch(/retry after|resets in/);
  });

  it.each([
    [
      'insufficient_quota',
      {},
      'quota',
      false,
      /Quota exceeded.*insufficient_quota.*Retries will not help/,
    ],
    [
      'rate_limit_exceeded',
      { 'retry-after-ms': '-1', 'x-ratelimit-reset-requests': '30s' },
      'rate_limit',
      true,
      /resets in 30s/,
    ],
    [
      'rate_limit_exceeded',
      { 'retry-after': '7', 'x-ratelimit-reset-requests': 'invalid' },
      'rate_limit',
      true,
      /Rate limit exceeded.*429.*retry after 7s/,
    ],
  ] as const)(
    'classifies %s (%j) for the scheduler when tool polling fails',
    async (code, headers, kind, retry, diagnostic) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      serveRun([error(429, code, 'busy', headers)]);
      const result = await ask(tools);
      expect(result.error).toMatch(diagnostic);
      expect(result.metadata?.rateLimitKind).toBe(kind);
      expect(isProviderResponseRateLimited(result, undefined)).toBe(retry);
    },
  );

  it('reports a failure reading completed messages', async () => {
    serveRun([], error(400, 'bad_message', 'unreadable'));
    expect((await ask()).error).toMatch(/Error processing run results.*unreadable/);
  });
});

function required(...names: string[]) {
  return {
    status: 'requires_action',
    required_action: {
      type: 'submit_tool_outputs',
      submit_tool_outputs: {
        tool_calls: names.map((name) => ({
          id: 'call-' + name,
          type: 'function',
          function: { name, arguments: '{"city":"Rome"}' },
        })),
      },
    },
  };
}

describe('Azure assistant runs', () => {
  aroundEach(withoutCache);

  async function expectPollingWithRefresh(config: AzureAssistantOptions = {}) {
    vi.useFakeTimers();
    const { AzureCliCredential: Credential } = await import('@azure/identity');
    vi.spyOn(Credential.prototype, 'getToken')
      .mockResolvedValueOnce({ token: 'first', expiresOnTimestamp: Date.now() + 330_000 })
      .mockResolvedValueOnce({ token: 'fresh', expiresOnTimestamp: Date.now() + 3_600_000 });
    const result = ask({ apiKey: undefined, ...config });
    await vi.advanceTimersByTimeAsync(999);
    expect(requests(run, 'GET')).toHaveLength(1);
    const firstTokenRequests = http.mock.calls.length;
    vi.setSystemTime(Date.now() + 30_000);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests(run, 'GET')).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1499);
    expect(requests(run, 'GET')).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests(thread + '/messages', 'GET')).toHaveLength(1);
    expect(await result).toEqual({ output: answer });
    for (const [index, [request]] of http.mock.calls.entries()) {
      const token = index < firstTokenRequests ? 'first' : 'fresh';
      expect(request.headers.get('authorization')).toBe('Bearer ' + token);
    }
  }

  it('posts the question and run settings, then polls with backoff and refreshed Entra headers', async () => {
    serveRun([{ status: 'queued' }, pending]);
    await expectPollingWithRefresh({ temperature: 0.7, instructions: 'Summarize' });
    expect(requests(run, 'GET')).toHaveLength(3);
    expect(await requests(thread + '/messages')[0].json()).toEqual({
      role: 'user',
      content: 'question',
    });
    expect(await requests(thread + '/runs')[0].json()).toMatchObject({
      assistant_id: 'writer',
      temperature: 0.7,
      instructions: 'Summarize',
    });
  });

  it.each([
    ['ordinary', {}, pending, /timed out after 500ms.*Last status: in_progress/],
    [
      'callback',
      { functionToolCallbacks: { lookup: async () => 'found' } },
      required('lookup'),
      /timed out after 500ms/,
    ],
  ] as const)(
    'stops %s polling after the configured deadline',
    async (_, config, initial, diagnostic) => {
      vi.useFakeTimers();
      serveRun([initial, pending]);
      const result = ask({ ...config, maxPollTimeMs: 500 });
      await vi.advanceTimersByTimeAsync(1000);
      const response = await Promise.race([result, Promise.resolve(undefined)]);
      expect(response?.error).toMatch(diagnostic);
      expect(requests(thread + '/messages', 'GET')).toHaveLength(0);
    },
  );

  it('reports required action without callbacks', async () => {
    serveRun([required('lookup')]);
    expect(await ask()).toEqual({ error: 'Thread run failed with status: requires_action' });
    expect(requests(submit)).toHaveLength(0);
  });

  it('submits function and string callback results and redacts a thrown error', async () => {
    serveRun([{ status: 'queued' }, required('lookup', 'city', 'broken')]);
    const lookup = vi.fn().mockResolvedValue('found');
    const broken = vi.fn().mockRejectedValue(new Error('private detail'));
    await expectPollingWithRefresh({
      functionToolCallbacks: {
        lookup,
        city: 'async function(args) { return JSON.parse(args).city; }',
        broken,
      },
    });
    expect(lookup).toHaveBeenCalledExactlyOnceWith(
      '{"city":"Rome"}',
      expect.objectContaining({
        threadId: 'thread-123',
        runId: 'run-123',
        assistantId: 'writer',
        provider: 'azure',
      }),
    );
    expect(broken).toHaveBeenCalledOnce();
    const submissions = requests(submit);
    expect(submissions).toHaveLength(1);
    expect(new URL(submissions[0].url).searchParams.get('api-version')).toBe('2024-04-01-preview');
    expect((await submissions[0].json()).tool_outputs).toEqual([
      { tool_call_id: 'call-lookup', output: 'found' },
      { tool_call_id: 'call-city', output: 'Rome' },
      {
        tool_call_id: 'call-broken',
        output: '{"error":"Error in broken: Function callback failed"}',
      },
    ]);
  });

  it('renders tool steps between the user message and chronological assistant replies', async () => {
    serveRun(
      [],
      [
        message('assistant', 'second', 2),
        message('assistant', 'first', 1),
        message('user', 'question'),
      ],
      [
        { type: 'function', function: { name: 'lookup', arguments: '{"id":1}', output: 'found' } },
        {
          type: 'code_interpreter',
          code_interpreter: { input: 'print(42)', outputs: [{ type: 'logs', logs: '42' }] },
        },
        { type: 'file_search', file_search: { query: 'weather', results: ['city.txt'] } },
        { type: 'retrieval' },
        { type: 'custom' },
      ],
    );
    expect((await ask()).output).toBe(
      [
        '[User] question',
        '[Call function lookup with arguments {"id":1}]',
        '[Function output: found]',
        '[Code interpreter input]',
        'print(42)',
        '[Code interpreter output]',
        '42',
        '[Ran file search]',
        '[File search details: {"query":"weather","results":["city.txt"]}]',
        '[Ran retrieval]',
        '[Unknown tool call type: custom]',
        '[Assistant] first',
        '[Assistant] second',
      ].join('\n\n'),
    );
  });

  it('renders tool steps with no messages using an environment-only deployment', async () => {
    const provider = new AzureAssistantProvider('writer', {
      env: { AZURE_API_HOST: 'models.example', AZURE_API_KEY: 'test-key' },
    });
    serveRun(
      [],
      [],
      [{ type: 'file_search', file_search: { query: 'weather', results: ['a.txt', 'b.txt'] } }],
    );
    expect((await provider.callApi('question')).output).toBe(
      '[Ran file search]\n\n[File search details: {"query":"weather","results":["a.txt","b.txt"]}]',
    );
  });
});
