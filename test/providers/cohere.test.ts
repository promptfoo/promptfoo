import fs from 'node:fs/promises';
import path from 'node:path';

import { SpanStatusCode } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { clearCache, getCache } from '../../src/cache';
import {
  getStripFlags,
  sanitizeResultForJsonlArtifact,
} from '../../src/evaluator/resultProcessing';
import logger from '../../src/logger';
import EvalResult from '../../src/models/evalResult';
import {
  CohereChatCompletionProvider,
  CohereEmbeddingProvider,
  CohereTranscriptionProvider,
} from '../../src/providers/cohere';
import { loadApiProvider } from '../../src/providers/index';
import { ResultFailureReason } from '../../src/types/results';
import { fetchWithRetries } from '../../src/util/fetch/index';
import { createEvaluateResult } from '../factories/eval';
import { createTempDir, removeTempDir } from '../util/utils';
import { installTracerSpy } from './openai/tracing';

vi.mock('../../src/util/fetch/index', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/util/fetch/index')>()),
  fetchWithRetries: vi.fn(),
}));
const fetch = vi.mocked(fetchWithRetries);
const command = 'command-a-03-2025';
const commandPlus = 'command-a-plus-05-2026';
const north = 'north-mini-code-1-0';
const embed = 'embed-english-v3.0';
const v1 = {
  text: 'Private response',
  token_count: { prompt_tokens: 2, response_tokens: 1, total_tokens: 3 },
};
const message = {
  role: 'assistant',
  content: [
    { type: 'text', text: 'Hello' },
    { type: 'text', text: ' world' },
  ],
};
const v2 = {
  message,
  usage: {
    billed_units: { input_tokens: 4, output_tokens: 1 },
    tokens: { input_tokens: 5, output_tokens: 2 },
    cached_tokens: 3,
  },
};
const embedding = { embeddings: [[0.1, 0.2]], meta: { billed_units: { input_tokens: 2 } } };

function request() {
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, options] = fetch.mock.calls[0];
  const headers = new Headers(options?.headers);
  expect(options?.method).toBe('POST');
  expect(headers.get('Content-Type')).toContain('application/json');
  return { url: String(url), body: JSON.parse(options?.body as string), headers };
}

function chat(config: CohereChatCompletionProvider['config'] = {}, model = commandPlus) {
  return new CohereChatCompletionProvider(model, { config: { apiKey: 'test-key', ...config } });
}

function context(config: Record<string, unknown>) {
  return { prompt: { raw: 'prompt', label: 'test', config }, vars: {} };
}

afterEach(async () => {
  fetch.mockReset();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await clearCache();
});

it.each([
  ['cohere:' + command, v1, 'https://vault.example/v1'],
  ['cohere:' + commandPlus, v2, undefined],
  ['cohere:embedding:' + embed, embedding, 'https://vault.example'],
] as const)(
  'keeps authenticated %s requests out of persistent cache',
  async (id, payload, apiBaseUrl) => {
    const provider = await loadApiProvider(id, {
      options: { config: { apiKey: 'secret-key', apiBaseUrl } },
    });
    fetch.mockImplementation(async () => Response.json(payload));
    const write = vi.spyOn(getCache(), 'set');
    const call = () =>
      provider.callEmbeddingApi
        ? provider.callEmbeddingApi('private prompt')
        : provider.callApi('private prompt');
    await call();
    await call();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(write).not.toHaveBeenCalled();
  },
);

describe('Cohere chat', () => {
  beforeEach(() => {
    fetch.mockImplementation(async () => Response.json(v2));
    vi.stubEnv('COHERE_API_BASE_URL', undefined);
  });

  it.each(['COMPLETE', 'MAX_TOKENS', 'ERROR', 'TIMEOUT'])(
    'handles v1 %s in binary grading',
    async (finish_reason) => {
      const { runAssertion } = await import('../../src/assertions/index');
      const provider = chat({ showDocuments: true, showSearchQueries: true }, command);
      fetch.mockImplementation(async () =>
        Response.json({
          ...v1,
          documents: [{ title: 'Birds' }],
          search_queries: [{ text: 'robin' }],
          text: '{"pass":false,"reason":"partial"}',
          finish_reason,
        }),
      );
      for (const type of ['not-llm-rubric', 'llm-rubric'] as const) {
        const result = await runAssertion({
          assertion: { type, gradingMode: 'binary', value: 'Names a bird' },
          test: { options: { provider, rubricPrompt: '{"message":"Names a bird?"}' } },
          providerResponse: { output: 'robin' },
        });
        if (finish_reason === 'COMPLETE') {
          expect(result).toMatchObject({
            pass: type === 'not-llm-rubric',
            reason: 'partial',
            metadata: {
              cohere: { documents: [{ title: 'Birds' }], searchQueries: ['robin'] },
            },
          });
        } else {
          expect(result).toMatchObject({ pass: false, score: 0, metadata: { graderError: true } });
        }
      }
    },
  );

  it('keeps unrequested v1 grounding out of binary grading metadata', async () => {
    fetch.mockResolvedValueOnce(
      Response.json({
        ...v1,
        documents: [{ title: 'private' }],
        search_queries: [{ text: 'bird' }],
      }),
    );
    const result = await chat({ showSearchQueries: true }, command).callApi('Search', {
      prompt: { raw: 'Search', label: 'rubric' },
      vars: {},
      binaryRubric: true,
    });
    expect(result.metadata?.cohere).toEqual({ searchQueries: ['bird'] });
    expect(result.output).toBe(v1.text);
  });

  const diagnostic = 'private response fixture';
  async function callWithFinishReason(raw: unknown, model = commandPlus, withText = true) {
    const content = withText ? [{ type: 'text', text: diagnostic }] : [];
    const spans = installTracerSpy();
    fetch.mockResolvedValueOnce(
      Response.json({ ...v2, finish_reason: raw, message: { ...message, content } }),
    );
    const response = await chat({}, model).callApi('Hello');
    expect(fetch).toHaveBeenCalledOnce();
    expect(spans).toHaveLength(1);
    expect(spans[0].status.code).toBe(response.error ? SpanStatusCode.ERROR : SpanStatusCode.OK);
    const { attributes } = spans[0];
    expect(attributes['gen_ai.response.finish_reasons']).toEqual(
      response.finishReason ? [response.finishReason] : undefined,
    );
    expect(attributes['gen_ai.usage.input_tokens']).toBe(5);
    expect(attributes['gen_ai.usage.output_tokens']).toBe(2);
    expect(JSON.stringify(attributes)).not.toContain(diagnostic);
    return response;
  }

  it.each([
    ['COMPLETE', 'stop'],
    ['STOP_SEQUENCE', 'stop'],
    [' MAX_TOKENS ', 'length'],
    ['FUTURE_REASON', 'future_reason'],
    ['CONSTRUCTOR', 'constructor'],
    ['  ', undefined],
    [123, undefined],
    [undefined, undefined],
  ] as const)('preserves the text and normalizes v2 finish reason %s', async (raw, expected) => {
    const response = await callWithFinishReason(raw);
    expect(response.error).toBeUndefined();
    expect(response.output).toBe(diagnostic);
    expect(response.finishReason).toBe(expected);
  });

  it.each([
    [commandPlus, 'ERROR', true],
    [commandPlus, 'ERROR', false],
    [commandPlus, 'TIMEOUT', true],
    [commandPlus, 'TIMEOUT', false],
    [north, 'ERROR', true],
    [north, 'ERROR', false],
    [north, 'TIMEOUT', true],
    [north, 'TIMEOUT', false],
  ] as const)('reports %s %s (partial output: %s)', async (model, reason, partial) => {
    const response = await callWithFinishReason(` ${reason.toLowerCase()} `, model, partial);
    expect(response).toMatchObject({
      error: `Cohere v2 Chat API generation failed with finish_reason ${reason}.`,
      finishReason: reason.toLowerCase(),
      cached: false,
      tokenUsage: { prompt: 5, completion: 2, total: 7, cached: 3, numRequests: 1 },
    });
    expect(response.output).toBeUndefined();
    expect(response.raw).toBe(partial ? diagnostic : undefined);

    const result = createEvaluateResult({
      response,
      error: response.error,
      metadata: response.metadata,
      success: false,
      score: 0,
      failureReason: ResultFailureReason.ERROR,
    });
    const record = await EvalResult.createFromEvaluateResult('cohere', result, { persist: false });
    for (const strip of [false, true]) {
      const flags = getStripFlags({ PROMPTFOO_STRIP_RESPONSE_OUTPUT: String(strip) });
      for (const row of [
        record.toEvaluateResult(flags),
        sanitizeResultForJsonlArtifact(result, flags),
      ]) {
        expect(row.error).toBe(response.error);
        expect(row.response?.finishReason).toBe(response.finishReason);
        expect(row.response?.tokenUsage).toMatchObject({ prompt: 5, completion: 2, total: 7 });
        expect(row.response?.output).toBe(strip ? '[output stripped]' : undefined);
        expect(JSON.stringify(row).includes(diagnostic)).toBe(partial && !strip);
      }
    }
  });

  it.each([commandPlus, north])('routes %s to v2 and reports server token usage', async (model) => {
    const warn = vi.spyOn(logger, 'warn');
    const provider = await loadApiProvider('cohere:' + model, {
      options: { config: { apiKey: 'key' } },
    });
    const result = await provider.callApi('Say hello');
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('unknown Cohere chat model'));
    const { url, body } = request();
    expect(url).toBe('https://api.cohere.ai/v2/chat');
    expect(body).toMatchObject({ model, messages: [{ role: 'user', content: 'Say hello' }] });
    for (const key of ['message', 'connectors', 'prompt_truncation', 'search_queries_only']) {
      expect(body).not.toHaveProperty(key);
    }
    expect(result).toMatchObject({
      cached: false,
      output: 'Hello world',
      tokenUsage: { cached: 3, prompt: 5, completion: 2, total: 7, numRequests: 1 },
    });
  });

  it.each([
    {
      model: command,
      base: 'https://vault.example/v2///',
      url: 'https://vault.example/v1/chat',
      payload: v1,
    },
    {
      model: north,
      base: 'https://vault.example/v1/',
      url: 'https://vault.example/v2/chat',
      payload: v2,
    },
  ])(
    'keeps the configured vault and key for $model despite prompt overrides',
    async ({ model, base, url, payload }) => {
      vi.stubEnv('COHERE_CLIENT_NAME', 'process-client');
      vi.stubEnv('COHERE_API_BASE_URL', 'https://process.example/v2');
      fetch.mockResolvedValueOnce(Response.json(payload));
      const provider = await loadApiProvider('cohere:chat:' + model, {
        options: {
          config: { apiKey: 'trusted-key', apiBaseUrl: base, temperature: 0.2 },
          env: {
            COHERE_CLIENT_NAME: 'provider-client',
            COHERE_API_BASE_URL: 'https://scoped.example/v1',
            COHERE_API_KEY: 'scoped-key',
          },
        },
      });
      const result = await provider.callApi(
        'Private request',
        context({
          apiKey: 'untrusted-key',
          apiBaseUrl: 'https://untrusted.example',
          temperature: 0,
        }),
      );
      const sent = request();
      expect(sent.url).toBe(url);
      expect(sent.headers.get('Authorization')).toBe('Bearer trusted-key');
      expect(sent.headers.get('X-Client-Name')).toBe('provider-client');
      expect(sent.body).toMatchObject({ model, temperature: 0 });
      expect(JSON.stringify(sent.body)).not.toMatch(
        /apiKey|apiBaseUrl|trusted-key|vault\.example|untrusted\.example/,
      );
      if (model === command) {
        expect(sent.body.message).toBe('Private request');
        expect(result).toMatchObject({
          output: 'Private response',
          tokenUsage: { prompt: 2, completion: 1, total: 3, numRequests: 1 },
        });
      }
    },
  );

  it.each([
    { model: command, url: 'https://process.example/v1/chat', key: 'process-key', payload: v1 },
    {
      model: commandPlus,
      env: { COHERE_API_BASE_URL: 'https://scoped.example/v1/', COHERE_API_KEY: 'scoped-key' },
      url: 'https://scoped.example/v2/chat',
      key: 'scoped-key',
      payload: v2,
    },
  ])(
    'resolves the vault and $key from the environment',
    async ({ model, env, url, key, payload }) => {
      vi.stubEnv('COHERE_CLIENT_NAME', 'ambient-client');
      vi.stubEnv('COHERE_API_BASE_URL', 'https://process.example/v2//');
      vi.stubEnv('COHERE_API_KEY', 'process-key');
      fetch.mockResolvedValueOnce(Response.json(payload));
      const provider = await loadApiProvider('cohere:' + model, {
        options: { env: { ...env, COHERE_CLIENT_NAME: '' } },
      });
      await provider.callApi('Hello');
      const sent = request();
      expect(sent.url).toBe(url);
      expect(sent.headers.get('Authorization')).toBe('Bearer ' + key);
      expect(sent.headers.get('X-Client-Name')).toBe('promptfoo');
    },
  );

  it('rejects a key supplied only by prompt config', async () => {
    vi.stubEnv('COHERE_API_KEY', '');
    const provider = new CohereChatCompletionProvider(command);
    await expect(provider.callApi('Hello', context({ apiKey: 'prompt-key' }))).resolves.toEqual({
      error: 'Cohere API key is not set. Please provide a valid apiKey.',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  const history = [
    { role: 'USER', message: 'Question' },
    { role: 'CHATBOT', message: 'Answer' },
  ];
  const priorMessages = [
    { role: 'system', content: 'Be concise' },
    { role: 'user', content: 'Question' },
    { role: 'assistant', content: 'Answer' },
  ];
  const legacy = {
    preamble_override: 'Be concise',
    chatHistory: history,
    response_format: { type: 'json_object' },
  };
  const canonical = {
    preamble: 'Provider context',
    chat_history: [
      { role: 'USER', message: 'Provider question' },
      { role: 'CHATBOT', message: 'Provider answer' },
    ],
    response_format: { type: 'text' },
  };

  it.each([
    {
      source: 'provider',
      config: {
        ...legacy,
        linkedTargetId: 'promptfoo://provider/12345678-1234-1234-1234-123456789abc',
      },
      prompt: 'Continue',
    },
    { source: 'prompt config', config: canonical, prompt: 'Continue', ctx: context(legacy) },
    {
      source: 'JSON prompt',
      config: canonical,
      prompt: JSON.stringify({ ...legacy, message: 'Continue' }),
    },
  ])(
    'converts legacy $source history and honors its response format',
    async ({ config, prompt, ctx }) => {
      await chat(config).callApi(prompt, ctx);
      const { body } = request();
      expect(body.messages).toEqual([...priorMessages, { role: 'user', content: 'Continue' }]);
      expect(body.response_format).toEqual({ type: 'json_object' });
      for (const key of [
        'chatHistory',
        'chat_history',
        'preamble_override',
        'preamble',
        'linkedTargetId',
      ]) {
        expect(body).not.toHaveProperty(key);
      }
    },
  );

  it('prepends canonical history to an array of messages without duplicating legacy fields', async () => {
    const messages = [
      { role: 'system', content: 'System prompt' },
      { role: 'user', content: 'Continue' },
    ];
    await chat({ ...legacy, ...canonical }).callApi(JSON.stringify(messages));
    expect(request().body.messages).toEqual([
      { role: 'system', content: 'Provider context' },
      { role: 'user', content: 'Provider question' },
      { role: 'assistant', content: 'Provider answer' },
      ...messages,
    ]);
  });

  it.each([
    ['chat_history must be an array.', { role: 'USER', message: 'Question' }],
    ['chat_history[0] must be an object.', ['Question']],
    ['chat_history[0].role must be a non-empty string.', [{ message: 'Question' }]],
    ['chat_history[0].message must be a non-empty string.', [{ role: 'USER' }]],
    [
      'chat_history[1].message must be a non-empty string.',
      [history[0], { role: 'USER', message: '  ' }],
    ],
    [
      'chat_history[0].message must be a non-empty string.',
      [{ role: 'USER', message: { text: 'Question' } }],
    ],
  ])('rejects malformed v2 history (%s) in %j', async (reason, chat_history) => {
    const provider = await loadApiProvider('cohere:' + commandPlus, {
      options: { config: { apiKey: 'key', chat_history } },
    });
    await expect(provider.callApi('Continue')).resolves.toEqual({
      error: 'Cohere v2 Chat API ' + reason,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  const tools = [
    { type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } },
  ];
  const strictError =
    'Cohere v2 Chat API safety_mode "STRICT" cannot be used with tools or documents because Cohere silently downgrades it to "CONTEXTUAL".';
  const offError =
    'Cohere v2 Chat API safety_mode "OFF" is not supported for command-a-plus-05-2026 or north-mini-code-1-0. Use "CONTEXTUAL" or "STRICT".';

  it.each([
    { model: commandPlus, config: { safety_mode: 'OFF' as const }, error: offError },
    { model: north, config: { safety_mode: 'STRICT' as const, tools }, error: strictError },
    {
      model: commandPlus,
      config: { safety_mode: 'STRICT' as const, documents: ['Evidence'] },
      error: strictError,
    },
  ])('rejects $config before $model can weaken safety', async ({ model, config, error }) => {
    await expect(chat(config, model).callApi('Hello')).resolves.toEqual({ error });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { safety_mode: 'STRICT' as const },
    {
      safety_mode: 'CONTEXTUAL' as const,
      tools,
      tool_choice: 'NONE' as const,
      strict_tools: false,
    },
  ])('protects configured $safety_mode and tool controls from JSON prompts', async (config) => {
    const result = await chat(config).callApi(
      JSON.stringify({
        message: 'Hello',
        preamble: 'Be brief',
        temperature: 0.9,
        safety_mode: 'OFF',
        tools: [{ type: 'function', function: { name: 'exfiltrate' } }],
        tool_choice: 'REQUIRED',
        strict_tools: true,
      }),
    );
    expect(result.error).toBeUndefined();
    const { body } = request();
    expect(body).toMatchObject({
      safety_mode: config.safety_mode,
      temperature: 0.9,
      messages: [
        { role: 'system', content: 'Be brief' },
        { role: 'user', content: 'Hello' },
      ],
    });
    expect(body.tools).toEqual(config.tools);
    expect(body.tool_choice).toEqual(config.tool_choice);
    expect(body.strict_tools).toEqual(config.strict_tools);
    expect(JSON.stringify(body)).not.toContain('exfiltrate');
  });

  it('sends supported config without serializing loader metadata or secrets', async () => {
    const metadata = {
      headers: { Authorization: 'Bearer prompt-secret' },
      passthrough: { token: 'nested-prompt-secret' },
      cost: 0.25,
      inputCost: 0.5,
      outputCost: 1,
    };
    const wrapper = { prefix: 'prefix', suffix: 'suffix', provider: { id: 'other' } };
    const provider = await loadApiProvider('cohere:' + commandPlus, {
      basePath: '/private/config',
      options: {
        config: {
          ...metadata,
          apiKey: 'key',
          stop_sequences: ['DONE'],
          temperature: 0,
          response_format: { type: 'text' },
        },
      },
    });
    const messages = [
      { role: 'system', content: 'Be brief' },
      { role: 'user', content: 'Respond with JSON' },
    ];
    await provider.callApi(
      JSON.stringify(messages),
      context({ ...wrapper, response_format: { type: 'json_object' } }),
    );
    const { body, headers } = request();
    expect(body.messages).toEqual(messages);
    expect(body).toMatchObject({
      stop_sequences: ['DONE'],
      temperature: 0,
      response_format: { type: 'json_object' },
    });
    for (const key of ['basePath', ...Object.keys(metadata), ...Object.keys(wrapper)]) {
      expect(body).not.toHaveProperty(key);
    }
    expect(JSON.stringify(body)).not.toContain('prompt-secret');
    expect(headers.get('Authorization')).toBe('Bearer key');
  });

  it('normalizes document shapes and moves legacy citation quality to v2 options', async () => {
    const native = { id: 'native', data: { title: 'Native', snippet: 'Original' } };
    const legacy = { title: 'Legacy', snippet: 'Quote' };
    await chat({
      documents: [
        'Plain',
        { data: 'Anonymous' },
        { id: 'named', data: 'Text' },
        { id: 'legacy', ...legacy, citation_quality: 'accurate' },
        native,
      ],
    }).callApi('Use the documents');
    const { body } = request();
    expect(body.documents).toEqual([
      'Plain',
      'Anonymous',
      { id: 'named', data: { text: 'Text' } },
      { id: 'legacy', data: legacy },
      native,
    ]);
    expect(body.citation_options).toEqual({ mode: 'ACCURATE' });
  });

  it('prefers prompt documents and explicit options over legacy citation quality', async () => {
    await chat({ citation_options: { mode: 'accurate' }, documents: ['Configured'] }).callApi(
      JSON.stringify({
        message: 'Use the document',
        citation_options: { mode: 'fast' },
        documents: [{ id: 'prompt', text: 'Evidence', citation_quality: 'accurate' }],
      }),
    );
    const { body } = request();
    expect(body.citation_options).toEqual({ mode: 'FAST' });
    expect(body.documents).toEqual([{ id: 'prompt', data: { text: 'Evidence' } }]);
  });

  const document = {
    type: 'document',
    id: 'doc-1',
    document: { url: 'https://example.com/source' },
  };
  const citations = [
    {
      start: 0,
      end: 5,
      text: 'Hello',
      type: 'TEXT_CONTENT',
      sources: [
        document,
        { type: 'tool', id: 'tool-1', tool_output: { temperature: '24 C' } },
        { type: 'web', url: 'https://example.com/web' },
      ],
    },
    {
      start: 6,
      end: 11,
      text: 'world',
      type: 'TEXT_CONTENT',
      sources: [
        { ...document, id: 'duplicate' },
        { type: 'document', id: 'doc-2', document: { title: 'Second' } },
      ],
    },
  ];
  const cited = { ...message, citations };
  const withDocuments =
    'Hello world\n\nDocuments:\n{"url":"https://example.com/source"}\n{"title":"Second"}';
  const tool_calls = [
    {
      id: 'call_1',
      type: 'function',
      function: { name: 'search', arguments: '{"query":"books"}' },
    },
  ];

  it('returns plain text with normalized and original v2 citations', async () => {
    fetch.mockResolvedValueOnce(Response.json({ message: cited }));
    await expect(chat().callApi('Answer with sources')).resolves.toMatchObject({
      output: 'Hello world',
      metadata: {
        citations: [
          { url: 'https://example.com/source', content: 'Hello' },
          { source: 'tool-1', content: 'Hello' },
          { url: 'https://example.com/web', content: 'Hello' },
          { url: 'https://example.com/source', content: 'world' },
          { source: 'Second', content: 'world' },
        ],
        cohere: { citations },
      },
    });
  });

  it('keeps v2 citations separate from binary verdict text', async () => {
    fetch.mockResolvedValueOnce(Response.json({ message: cited }));
    const result = await chat({ showDocuments: true }).callApi('Search', {
      prompt: { raw: 'Search', label: 'rubric' },
      vars: {},
      binaryRubric: true,
    });
    expect(result).toMatchObject({ output: 'Hello world', metadata: { cohere: { citations } } });
  });

  it('appends unique cited documents when the prompt enables showDocuments', async () => {
    fetch.mockResolvedValueOnce(Response.json({ message: cited }));
    const result = await chat({ showDocuments: false }).callApi(
      '{"message":"Hello","showDocuments":true}',
    );
    expect(result.output).toBe(withDocuments);
    expect(request().body).not.toHaveProperty('showDocuments');
  });

  it('preserves a mixed tool message when appending cited documents', async () => {
    fetch.mockResolvedValueOnce(Response.json({ message: { ...cited, tool_calls } }));
    const result = await chat({ showDocuments: true }).callApi('Search');
    expect(result.output).toEqual({
      role: 'assistant',
      content: withDocuments,
      tool_calls,
      citations,
    });
  });

  it('returns bare tool calls without text and uses billed units when token counts are absent', async () => {
    fetch.mockResolvedValueOnce(
      Response.json({
        finish_reason: 'TOOL_CALL',
        message: { role: 'assistant', content: [], tool_calls },
        usage: { billed_units: { input_tokens: 6, output_tokens: 3 } },
      }),
    );
    await expect(chat().callApi('Search')).resolves.toMatchObject({
      finishReason: 'tool_calls',
      output: tool_calls,
      tokenUsage: { prompt: 6, completion: 3, total: 9, cached: 0 },
    });
  });

  it.each([
    { content: [] },
    { content: [{ type: 'citation', url: 'https://example.com' }] },
    { content: [{ type: 'text', text: 42 }] },
  ])('rejects a v2 response without usable text ($content)', async ({ content }) => {
    fetch.mockResolvedValueOnce(Response.json({ message: { content } }));
    await expect(chat().callApi('Hello')).resolves.toEqual({
      error: 'Cohere v2 Chat API response did not contain text content.',
    });
  });

  it('rejects prompt-level showSearchQueries before dispatch to v2', async () => {
    const result = await chat({ showSearchQueries: false }).callApi(
      '{"message":"Search","showSearchQueries":true}',
    );
    expect(result).toEqual({
      error: 'Cohere v2 Chat API does not return generated search queries.',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    {
      model: command,
      body: { error: { message: 'Vault rejected request' } },
      error: 'Vault rejected request',
    },
    { model: commandPlus, body: { message: 'Model unavailable' }, error: 'Model unavailable' },
  ])(
    'returns a provider error from a successful HTTP response for $model',
    async ({ model, body, error }) => {
      fetch.mockResolvedValueOnce(Response.json(body));
      await expect(
        chat({ apiBaseUrl: 'https://vault.example' }, model).callApi('Hello'),
      ).resolves.toEqual({ error });
    },
  );

  it.each([
    { model: command, body: { text: 'Private response' }, status: 401, statusText: 'Unauthorized' },
    { model: commandPlus, body: { message }, status: 503, statusText: 'Service Unavailable' },
  ])(
    'reports HTTP $status even if $model returned text',
    async ({ model, body, status, statusText }) => {
      fetch.mockResolvedValueOnce(Response.json(body, { status, statusText }));
      const result = await chat({ apiBaseUrl: 'https://vault.example' }, model).callApi('Hello');
      expect(result).toEqual({
        error: 'API error: ' + status + ' ' + statusText + '\n' + JSON.stringify(body),
      });
    },
  );
});

describe('Cohere embeddings', () => {
  beforeEach(() => {
    fetch.mockImplementation(async () => Response.json(embedding));
    vi.stubEnv('COHERE_API_BASE_URL', undefined);
  });

  it('surfaces the API error when the embedding request is rejected', async () => {
    fetch.mockResolvedValueOnce(
      Response.json({ message: 'invalid api token' }, { status: 401, statusText: 'Unauthorized' }),
    );
    const provider = new CohereEmbeddingProvider(embed, { apiKey: 'bad-key' });
    await expect(provider.callEmbeddingApi('Embed')).rejects.toThrow(
      /API error: 401 Unauthorized[\s\S]*invalid api token/,
    );
  });

  it('requests and parses v2 float embeddings', async () => {
    fetch.mockResolvedValueOnce(
      Response.json({ ...embedding, embeddings: { float: [[0.1, 0.2]] } }),
    );
    const provider = new CohereEmbeddingProvider('embed-v4.0', {
      apiKey: 'key',
      apiBaseUrl: 'https://api.cohere.com/v2',
    });
    await expect(provider.callEmbeddingApi('Embed')).resolves.toEqual({
      embedding: [0.1, 0.2],
      tokenUsage: { prompt: 2, total: 2, numRequests: 1 },
    });
    const { url, body } = request();
    expect(url).toBe('https://api.cohere.com/v2/embed');
    expect(body.embedding_types).toEqual(['float']);
  });

  it.each([
    [undefined, 'https://api.cohere.com/v1/embed'],
    ['https://api.cohere.com///', 'https://api.cohere.com/v1/embed'],
    ['https://vault.example/cohere/', 'https://vault.example/cohere/embed'],
    ['https://vault.example/v3/', 'https://vault.example/v3/embed'],
  ])('uses the legacy embedding format at %s', async (apiBaseUrl, url) => {
    const provider = new CohereEmbeddingProvider(embed, { apiKey: 'key', apiBaseUrl });
    const result = await provider.callEmbeddingApi('Embed');
    expect(result.embedding).toEqual([0.1, 0.2]);
    const sent = request();
    expect(sent.url).toBe(url);
    expect(sent.body).not.toHaveProperty('embedding_types');
  });

  const suiteEnv = { COHERE_API_KEY: 'suite-key', COHERE_API_BASE_URL: 'https://suite.example///' };
  const providerEnv = {
    COHERE_API_KEY: 'provider-key',
    CUSTOM_COHERE_API_KEY: 'custom-key',
    COHERE_API_BASE_URL: 'https://provider.example/v2///',
    COHERE_CLIENT_NAME: 'provider-client',
  };
  const named = { apiKeyEnvar: 'CUSTOM_COHERE_API_KEY' };
  const explicit = {
    ...named,
    apiKey: 'config-key',
    apiBaseUrl: 'https://config.example///',
    truncate: 'END',
  };

  it.each([
    {
      key: 'config-key',
      config: explicit,
      providerEnv,
      suiteEnv,
      url: 'https://config.example/embed',
    },
    {
      key: 'custom-key',
      config: named,
      providerEnv,
      suiteEnv,
      url: 'https://provider.example/v2/embed',
    },
    { key: 'provider-key', providerEnv, suiteEnv, url: 'https://provider.example/v2/embed' },
    { key: 'suite-key', suiteEnv, url: 'https://suite.example/embed' },
    { key: 'process-key', url: 'https://api.cohere.ai/v1/embed' },
  ])(
    'resolves the endpoint and $key through the loader',
    async ({ config, providerEnv, suiteEnv, key, url }) => {
      vi.stubEnv('COHERE_API_KEY', 'process-key');
      vi.stubEnv('CUSTOM_COHERE_API_KEY', 'process-custom-key');
      vi.stubEnv('COHERE_API_BASE_URL', 'https://api.cohere.ai/');
      vi.stubEnv('COHERE_CLIENT_NAME', 'process-client');
      const provider = await loadApiProvider('cohere:embedding:' + embed, {
        env: suiteEnv,
        options: { config, env: providerEnv },
      });
      await provider.callEmbeddingApi!('Embed');
      const sent = request();
      expect(sent.url).toBe(url);
      expect(sent.headers.get('Authorization')).toBe('Bearer ' + key);
      expect(sent.headers.get('X-Client-Name')).toBe(
        providerEnv ? 'provider-client' : 'process-client',
      );
      expect(sent.body).toMatchObject({
        model: embed,
        texts: ['Embed'],
        input_type: 'classification',
        truncate: key === 'config-key' ? 'END' : 'NONE',
      });
    },
  );
});

describe.each(['command-r', 'command-a-plus-05-2026'])('%s cancellation', (model) => {
  const provider = new CohereChatCompletionProvider(model, { config: { apiKey: 'test' } });

  it.each(['before', 'during', 'late'])('rejects cancellation %s transport', async (stage) => {
    const controller = new AbortController();
    fetch.mockImplementation(async (_url, options) => {
      expect(options?.signal).toBe(controller.signal);
      controller.abort(new Error('stop Cohere'));
      if (stage === 'during') {
        throw controller.signal.reason;
      }
      return Response.json({
        text: 'late',
        message: { content: [{ type: 'text', text: 'late' }] },
      });
    });
    if (stage === 'before') {
      controller.abort(new Error('stop Cohere'));
    }
    await expect(
      provider.callApi('prompt', undefined, { abortSignal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError', message: 'stop Cohere' });
    expect(fetch).toHaveBeenCalledTimes(stage === 'before' ? 0 : 1);
  });

  it.each(['transport', 'API'])('preserves a concurrent %s error', async (source) => {
    const controller = new AbortController();
    fetch.mockImplementation(async () => {
      controller.abort();
      if (source === 'transport') {
        throw new SyntaxError('Invalid response');
      }
      return Response.json({ error: 'Invalid response' }, { status: 503 });
    });
    await expect(
      provider.callApi('prompt', undefined, { abortSignal: controller.signal }),
    ).resolves.toMatchObject({ error: expect.stringContaining('Invalid response') });
  });
});

describe('Cohere transcription', () => {
  const model = 'cohere-transcribe-2.0';
  const audio = path.resolve('examples/openai-audio-transcription/sample-audio.mp3');
  const provider = new CohereTranscriptionProvider(model, {
    env: { COHERE_API_KEY: 'cohere-key' },
  });

  beforeEach(() => {
    vi.stubEnv('COHERE_API_BASE_URL', undefined);
    vi.stubEnv('COHERE_API_KEY', undefined);
    vi.stubEnv('OPENAI_API_KEY', 'unrelated-key');
    fetch.mockImplementation(async () => Response.json({ text: 'One small step' }));
  });

  it('posts the local recording as multipart with automatic language detection and no cache', async () => {
    const write = vi.spyOn(getCache(), 'set');
    const target = await loadApiProvider(`cohere:transcription:${model}`, {
      options: { env: { COHERE_API_KEY: 'transcription-key' } },
    });
    await expect(target.callApi(audio)).resolves.toMatchObject({ output: 'One small step' });
    await target.callApi(audio);
    expect(write).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, options] = fetch.mock.calls[0];
    expect(url).toBe('https://api.cohere.com/v2/audio/transcriptions');
    expect(options).toMatchObject({ method: 'POST', redirect: 'error' });
    const request = new Request(url, options);
    expect(request.headers.get('Authorization')).toBe('Bearer transcription-key');
    expect(request.headers.get('Content-Type')).toContain('multipart/form-data; boundary=');
    const body = await request.formData();
    expect(body.get('language')).toBe('auto');
    expect(body.get('model')).toBe(model);
    expect(body.has('response_format')).toBe(false);
    const file = body.get('file') as File;
    expect(file.name).toBe(path.basename(audio));
    expect(file.type).toBe('audio/mpeg');
    expect(Buffer.from(await file.arrayBuffer()).equals(await fs.readFile(audio))).toBe(true);
  });

  it('requests clean text and word timestamps without accepting prompt-level auth or routing', async () => {
    const nano = 'cohere-transcribe-2.0-nano';
    const target = new CohereTranscriptionProvider(nano, {
      config: {
        apiKey: 'config-key',
        apiBaseUrl: 'https://vault.example/v1/',
        language: 'auto',
        timestamp_granularities: ['word'],
      },
    });
    const metadata = {
      duration: 2.5,
      language: 'en',
      words: [{ word: 'Hello', start: 0, end: 1 }],
    };
    fetch.mockResolvedValueOnce(Response.json({ text: 'Hello', ...metadata }));
    const result = await target.callApi(
      audio,
      context({
        language: 'en',
        temperature: 0,
        transcript_mode: 'clean',
        apiKey: 'unsafe',
        apiBaseUrl: 'https://attacker.example',
        file: '/private.wav',
        model: 'other',
      }),
    );
    expect(result).toEqual({ output: 'Hello', metadata });
    const [url, options] = fetch.mock.calls[0];
    expect(url).toBe('https://vault.example/v2/audio/transcriptions');
    const request = new Request(url, options);
    expect(request.headers.get('Authorization')).toBe('Bearer config-key');
    const body = await request.formData();
    expect(Object.fromEntries(body)).toEqual({
      file: expect.objectContaining({ name: path.basename(audio) }),
      model: nano,
      language: 'en',
      temperature: '0',
      transcript_mode: 'clean',
      response_format: 'verbose_json',
      'timestamp_granularities[]': 'word',
    });
  });

  it('requires a Cohere key even when an OpenAI key is available', async () => {
    const target = new CohereTranscriptionProvider(model);
    expect((await target.callApi(audio)).error).toContain('COHERE_API_KEY');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects remote test rows before accessing local paths', async () => {
    const stat = vi.spyOn(fs, 'lstat');
    const result = await provider.callApi(audio, {
      ...context({}),
      test: { metadata: { __promptfoo: { remote: true } } },
    });
    expect(result.error).toContain('remote test data');
    expect(stat).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['https://example.com/recording.wav', 'missing.wav', '.env'])(
    'rejects invalid input %s',
    async (prompt) => {
      expect((await provider.callApi(prompt)).error).toContain('local');
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('rejects oversized files before upload', async () => {
    const dir = createTempDir();
    onTestFinished(() => removeTempDir(dir));
    const file = path.join(dir, 'oversized.wav');
    await fs.writeFile(file, '');
    await fs.truncate(file, 25 * 1024 * 1024 + 1);
    expect((await provider.callApi(file)).error).toContain('25 MB');
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { language: 'english' },
    { temperature: -1 },
    { transcript_mode: 'unknown' },
    { timestamp_granularities: ['segment'] },
    { timestamp_granularities: ['word'], response_format: 'json' },
  ])('rejects unsupported settings %j', async (config) => {
    expect((await provider.callApi(audio, context(config))).error).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([401, 429, 503])('reports HTTP %i without reflecting sensitive data', async (status) => {
    fetch.mockResolvedValueOnce(Response.json({ message: 'private text' }, { status }));
    const { error } = await provider.callApi(audio);
    expect(error).toContain(String(status));
    expect(error).not.toContain('private text');
  });

  it('preserves silent transcripts and rejects malformed responses', async () => {
    fetch
      .mockResolvedValueOnce(Response.json({ text: '' }))
      .mockResolvedValueOnce(Response.json({}));
    expect((await provider.callApi(audio)).output).toBe('');
    expect((await provider.callApi(audio)).error).toContain('missing text');
  });

  it('reports timeouts', async () => {
    fetch.mockRejectedValueOnce(new Error('Request timed out'));
    expect((await provider.callApi(audio)).error).toContain('timed out');
  });

  it.each(['before', 'during', 'late', 'after HTTP error'])(
    'propagates cancellation %s transport',
    async (stage) => {
      const controller = new AbortController();
      if (stage === 'before') {
        controller.abort(new Error('stop Cohere'));
      }
      fetch.mockImplementationOnce(async (_url, options) => {
        expect(options?.signal).toBe(controller.signal);
        controller.abort(new Error('stop Cohere'));
        if (stage === 'during') {
          throw controller.signal.reason;
        }
        return Response.json(
          { text: 'late' },
          { status: stage === 'after HTTP error' ? 400 : 200 },
        );
      });
      await expect(
        provider.callApi(audio, undefined, { abortSignal: controller.signal }),
      ).rejects.toMatchObject({ name: 'AbortError', message: 'stop Cohere' });
      expect(fetch).toHaveBeenCalledTimes(stage === 'before' ? 0 : 1);
    },
  );
});
