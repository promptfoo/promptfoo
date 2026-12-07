import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAiAssistantProvider } from '../../../src/providers/openai/assistant';
import { mockProcessEnv } from '../../util/utils';
import { installTracerSpy } from './tracing';

const http = vi.fn<typeof fetch>();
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
  return http.mock.calls.map(
    ([url, options]) => `${options?.method} ${new URL(String(url)).pathname}`,
  );
}

function call(id: string, name: string) {
  return { id, type: 'function', function: { name, arguments: '{"city":"Lima"}' } };
}

beforeEach(() => {
  vi.stubGlobal('fetch', http);
  http.mockImplementation(async () =>
    Response.json({ error: { message: 'Unexpected request' } }, { status: 400 }),
  );
  return mockProcessEnv(
    { OPENAI_API_KEY: 'assistant-key', OPENAI_API_BASE_URL: 'https://gateway.example/v1' },
    { clearPrefixes: ['OPENAI_'] },
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  http.mockReset();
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
    expect(new URL(String(http.mock.calls[0][0])).origin).toBe('https://gateway.example');
    const options = http.mock.calls[0][1];
    expect(JSON.parse(String(options?.body))).toMatchObject({
      assistant_id: 'asst-1',
      temperature: 0,
      thread: { messages: [{ role: 'user', content: 'Capital of Peru?' }] },
    });
    expect(Object.fromEntries(new Headers(options?.headers))).toMatchObject({
      authorization: 'Bearer assistant-key',
      'openai-organization': 'org-1',
    });
    expect(new URL(String(http.mock.calls[2][0])).searchParams.get('order')).toBe('asc');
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
    for (const [url, options] of http.mock.calls) {
      const request = new URL(String(url));
      expect(request.origin).toBe('https://gateway.example');
      expect(request.searchParams.get('api_key')).toBe('private');
      expect(request.hash).toBe('');
      const headers = new Headers(options?.headers);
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
    expect(JSON.parse(String(http.mock.calls[2][1]?.body))).toEqual({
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
