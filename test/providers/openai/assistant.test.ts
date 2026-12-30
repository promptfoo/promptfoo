import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAiAssistantProvider } from '../../../src/providers/openai/assistant';
import { mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { installTracerSpy } from './tracing';

const http = mockHttp('OPENAI_');
const run = { id: 'run-7', thread_id: 'thread-3' };
const completed = {
  ...run,
  status: 'completed',
  usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 },
};
const messageStep = {
  id: 'step-1',
  step_details: { type: 'message_creation', message_creation: { message_id: 'msg-2' } },
};
const thread = '/v1/threads/thread-3';
const job = thread + '/runs/run-7';

function assistant(config: OpenAiAssistantProvider['assistantConfig'] = {}) {
  return new OpenAiAssistantProvider('asst-1', { config });
}

function reply(body: unknown, status = 200) {
  http.mockResolvedValueOnce(Response.json(body, { status }));
}

function begin() {
  reply({ ...run, status: 'queued' });
}

function paths() {
  return http.mock.calls.map(([{ url, method }]) => `${method} ${new URL(url).pathname}`);
}

function call(id: string, name: string) {
  return { id, type: 'function', function: { name, arguments: '{"city":"Lima"}' } };
}

beforeEach(() => {
  mockProcessEnv({
    OPENAI_API_KEY: 'assistant-key',
    OPENAI_API_BASE_URL: 'https://gateway.example/v1',
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('Assistants API', () => {
  it('creates a thread with zero temperature and follows the run and message IDs', async () => {
    const spans = installTracerSpy();
    begin();
    reply(completed);
    reply({ data: [messageStep] });
    reply({ role: 'assistant', content: [{ type: 'text', text: { value: 'Lima' } }] });
    const result = await assistant({ temperature: 0, organization: 'org-1' }).callApi(
      'Capital of Peru?',
    );
    expect(result).toMatchObject({
      output: '[Assistant] Lima',
      tokenUsage: { prompt: 9, completion: 2, total: 11 },
    });
    expect(paths()).toEqual([
      'POST /v1/threads/runs',
      'GET ' + job,
      'GET ' + job + '/steps',
      'GET ' + thread + '/messages/msg-2',
    ]);
    const [create] = http.mock.calls[0];
    expect(new URL(create.url).origin).toBe('https://gateway.example');
    expect(await create.json()).toMatchObject({
      assistant_id: 'asst-1',
      temperature: 0,
      thread: { messages: [{ role: 'user', content: 'Capital of Peru?' }] },
    });
    expect(Object.fromEntries(create.headers)).toMatchObject({
      authorization: 'Bearer assistant-key',
      'openai-organization': 'org-1',
    });
    expect(new URL(http.mock.calls[2][0].url).searchParams.get('order')).toBe('asc');
    const span = spans.find((span) => span.name === 'invoke_agent');
    expect(span).toMatchObject({
      ended: true,
      status: { code: 1 },
      attributes: {
        'gen_ai.provider.name': 'openai',
        'gen_ai.operation.name': 'invoke_agent',
        'gen_ai.agent.id': 'asst-1',
      },
    });
    expect(span?.attributes).not.toHaveProperty('gen_ai.agent.name');
    expect(span?.attributes).not.toHaveProperty('gen_ai.request.model');
  });

  it('keeps gateway credentials and the organization override on each SDK request', async () => {
    begin();
    reply(completed);
    reply({ data: [] });
    const provider = assistant({
      apiBaseUrl: 'https://gateway.example/v1?api_key=private#fragment',
      organization: 'old',
      headers: { 'openai-organization': 'tenant' },
    });
    await provider.callApi('Question');
    expect(paths()).toEqual(['POST /v1/threads/runs', 'GET ' + job, 'GET ' + job + '/steps']);
    for (const [{ url, headers }] of http.mock.calls) {
      const request = new URL(url);
      expect(request.origin).toBe('https://gateway.example');
      expect(request.searchParams.get('api_key')).toBe('private');
      expect(request.hash).toBe('');
      expect(headers.get('openai-organization')).toBe('tenant');
      expect(headers.has('x-openai-originator')).toBe(false);
    }
  });

  it('passes parsed arguments and context to callbacks, submits their outputs, and resumes the run', async () => {
    const lookup = vi.fn().mockResolvedValue({ country: 'Peru' });
    const provider = assistant({
      functionToolCallbacks: {
        lookup,
        city: '(args) => args.city',
        failure: async () => {
          throw new Error('Offline');
        },
      },
    });
    begin();
    const toolCalls = [call('tool-a', 'lookup'), call('tool-b', 'city'), call('tool-c', 'failure')];
    reply({
      ...run,
      status: 'requires_action',
      required_action: {
        type: 'submit_tool_outputs',
        submit_tool_outputs: { tool_calls: toolCalls },
      },
    });
    reply({ ...run, status: 'in_progress' });
    reply(completed);
    reply({
      data: [
        {
          step_details: {
            type: 'tool_calls',
            tool_calls: [
              {
                type: 'function',
                function: { name: 'city', arguments: '{"city":"Lima"}', output: 'Lima' },
              },
            ],
          },
        },
        messageStep,
      ],
    });
    reply({ role: 'assistant', content: [{ type: 'text', text: { value: 'Done' } }] });
    const result = await provider.callApi('Question');
    expect(lookup).toHaveBeenCalledWith(
      { city: 'Lima' },
      {
        threadId: 'thread-3',
        runId: 'run-7',
        assistantId: 'asst-1',
        provider: 'openai',
      },
    );
    expect(paths()[2]).toBe('POST ' + job + '/submit_tool_outputs');
    expect(await http.mock.calls[2][0].json()).toEqual({
      tool_outputs: [
        { tool_call_id: 'tool-a', output: '{"country":"Peru"}' },
        { tool_call_id: 'tool-b', output: 'Lima' },
        { tool_call_id: 'tool-c', output: '{"error":"Error in failure: Offline"}' },
      ],
    });
    expect(result.output).toBe(
      '[Call function city with arguments {"city":"Lima"}]\n\n[Function output: Lima]\n\n[Assistant] Done',
    );
  });

  it('reports the upstream run failure and ends the agent span in error', async () => {
    const spans = installTracerSpy();
    begin();
    reply({ ...run, status: 'failed', last_error: { message: 'Model overloaded' } });
    expect((await assistant().callApi('Question')).error).toContain('Model overloaded');
    expect(spans.find((span) => span.name === 'invoke_agent')).toMatchObject({
      ended: true,
      status: { code: 2 },
    });
  });

  it('surfaces the SDK error from creation', async () => {
    reply({ error: { type: 'invalid_request_error', message: 'Unknown assistant' } }, 400);
    expect((await assistant().callApi('Question')).error).toMatch(
      /invalid_request_error.*400.*Unknown assistant/,
    );
  });

  it('reports the SDK message when a gateway returns a plain-text denial', async () => {
    http.mockResolvedValueOnce(new Response('Project access denied', { status: 403 }));
    const provider = assistant({ apiBaseUrl: 'https://gateway.example/v1' });
    expect((await provider.callApi('Question')).error).toMatch(/403.*Project access denied/);
  });

  it.each(['https://api.openai.com/v1', 'https://eu.api.openai.com/v1'])(
    'rejects the retired Assistants API at %s before dispatch',
    (apiBaseUrl) => {
      expect(() => assistant({ apiBaseUrl })).toThrow(
        /retired the Assistants API.*openai:responses/,
      );
      expect(http).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, 'CUSTOM_ASSISTANT_KEY'])(
    'reports the missing selected key %s before dispatch',
    async (apiKeyEnvar) => {
      vi.stubEnv(apiKeyEnvar ?? 'OPENAI_API_KEY', undefined);
      await expect(assistant({ apiKeyEnvar }).callApi('Question')).rejects.toThrow(
        apiKeyEnvar ?? 'OPENAI_API_KEY',
      );
      expect(http).not.toHaveBeenCalled();
    },
  );
});

function requireTools(...names: string[]) {
  reply({
    ...run,
    status: 'requires_action',
    required_action: {
      type: 'submit_tool_outputs',
      submit_tool_outputs: { tool_calls: names.map((name) => call(name, name)) },
    },
  });
}
it.each(['constructor', '__proto__', 'toString', 'valueOf'])(
  'only dispatches an own %s callback',
  async (name) => {
    const callback = vi.fn(() => 'ok');
    const getter = vi.fn(() => callback);
    const callbacks = Object.create(Object.defineProperty({}, 'inherited', { get: getter }));
    Object.defineProperty(callbacks, name, { value: callback });
    begin();
    requireTools('inherited', name);
    reply({ ...run, status: 'in_progress' });
    reply(completed);
    reply({ data: [] });
    await assistant({ functionToolCallbacks: callbacks }).callApi('Question');
    expect(getter).not.toHaveBeenCalled();
    expect(callback).toHaveBeenCalledOnce();
    expect(await http.mock.calls[2][0].json()).toMatchObject({
      tool_outputs: [{ tool_call_id: name, output: 'ok' }],
    });
  },
);

it.each(['before', 'create', 'poll', 'delay', 'callback', 'submit', 'steps', 'message'])(
  'propagates cancellation during %s and cleans up a known active run',
  async (stage) => {
    const controller = new AbortController();
    const abortSignal = controller.signal;
    const reason = new Error('Stop the run');
    const abort = () => controller.abort(reason);
    const interrupt = () =>
      http.mockImplementationOnce(async (request) => {
        abort();
        expect(request.signal.aborted).toBe(true);
        throw reason;
      });
    const lookup = vi.fn(async () => {
      if (stage === 'callback') {
        abort();
        return new Promise<string>(() => {});
      }
      return 'ok';
    });
    if (stage === 'before') {
      abort();
    } else if (stage === 'create') {
      interrupt();
    } else {
      begin();
      if (stage === 'poll') {
        interrupt();
      } else if (stage === 'delay') {
        http.mockImplementationOnce(async () => {
          setTimeout(abort, 10);
          return Response.json({ ...run, status: 'in_progress' });
        });
      } else if (stage === 'callback' || stage === 'submit') {
        requireTools('lookup');
        if (stage === 'submit') {
          interrupt();
        }
      } else {
        reply(completed);
        if (stage === 'message') {
          reply({ data: [messageStep] });
        }
        interrupt();
      }
    }
    const active = ['poll', 'delay', 'callback', 'submit'].includes(stage);
    if (active) {
      reply({ ...run, status: 'cancelled' });
    }
    const provider = assistant({ functionToolCallbacks: { lookup } });
    await expect(provider.callApi('Question', undefined, { abortSignal })).rejects.toThrow();
    expect(abortSignal.aborted).toBe(true);
    const cleanup = paths().filter((path) => path.endsWith('/cancel'));
    expect(cleanup).toEqual(active ? ['POST ' + job + '/cancel'] : []);
    if (active) {
      expect(http.mock.lastCall![0].signal.aborted).toBe(false);
    }
    if (stage === 'before') {
      expect(http).not.toHaveBeenCalled();
    }
    if (stage === 'callback') {
      expect(lookup).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ abortSignal }),
      );
      expect(paths()).not.toContain('POST ' + job + '/submit_tool_outputs');
    }
  },
);
