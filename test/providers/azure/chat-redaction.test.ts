import { once } from 'node:events';
import http from 'node:http';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled, withCacheNamespace } from '../../../src/cache';
import logger from '../../../src/logger';
import { AzureChatCompletionProvider } from '../../../src/providers/azure/chat';
import { withFetchRetryContext } from '../../../src/util/fetch/retryContext';

const invalidCount = 'media-usage-body-secret-sentinel';
const untrustedMediaUsage: Record<string, object> = {
  'untrusted-prompt-image': { prompt_tokens_details: { image_tokens: invalidCount } },
  'untrusted-cached-audio-count': {
    prompt_tokens_details: { cached_tokens_details: { audio_tokens: invalidCount } },
  },
  'untrusted-cached-image': {
    prompt_tokens_details: { cached_tokens_details: { image_tokens: invalidCount } },
  },
  'untrusted-cache-write': { prompt_tokens_details: { cache_write_tokens: invalidCount } },
  'untrusted-completion-image': { completion_tokens_details: { image_tokens: invalidCount } },
};

describe('Azure chat redaction integration', () => {
  let apiBaseUrl: string;
  let server: http.Server;
  let sawSilentHeader = false;
  const requestCounts = new Map<string, number>();

  beforeAll(async () => {
    server = http.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk));
      }
      const body = Buffer.concat(chunks).toString('utf8');
      sawSilentHeader ||= request.headers['x-promptfoo-silent'] !== undefined;
      const mode = [
        'success',
        'hidden-choice',
        'malformed-alternate-content',
        'malformed-alternate-audio-format',
        'malformed-alternate-audio',
        'malformed-alternate-tool-sibling',
        'malformed-alternate-tool-call',
        'malformed-alternate-function-call',
        'malformed-tool-call',
        'malformed',
        'malformed-choice',
        'structured-error',
        'server-error',
        'stream',
        'refusal-audio',
        'refusal-content',
        'refusal-calls',
        'filtered-refusal',
        'refusal',
        'filtered-audio',
        'audio',
        'untrusted-total-token',
        'untrusted-prompt-token',
        'untrusted-completion-token',
        'untrusted-completion-details',
        'untrusted-completion-reasoning',
        'untrusted-completion-accepted',
        'untrusted-completion-rejected',
        'untrusted-prompt-details',
        'untrusted-prompt-input-detail',
        ...Object.keys(untrustedMediaUsage),
        'untrusted-logprobs',
        'untrusted-finish-reason',
        'untrusted-metadata',
        'tool-only',
        'invalid-tool-usage',
        'content-filter',
        'prompt-filter-error',
        'soft-rate-limit',
        'rate-limit',
      ].find((candidate) => body.includes(`${candidate}-prompt-secret-sentinel`));
      if (!mode) {
        response.writeHead(500);
        response.end('unknown test mode');
        return;
      }
      requestCounts.set(mode, (requestCounts.get(mode) ?? 0) + 1);

      if (mode === 'tool-only' || mode === 'invalid-tool-usage') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [{ message: { role: 'tool', content: 'tool-body-secret-sentinel' } }],
            usage: {
              prompt_tokens: mode === 'tool-only' ? 10 : invalidCount,
              completion_tokens: 0,
              total_tokens: 10,
            },
          }),
        );
        return;
      }

      if (mode.startsWith('malformed-alternate-')) {
        const alternate = mode.slice('malformed-alternate-'.length);
        const message: Record<string, unknown> = {
          role: 'assistant',
          content: 'safe alternate output',
        };
        if (alternate === 'content') {
          message.content = { private: 'malformed-content-body-secret-sentinel' };
          message.audio = {
            id: 'audio-id',
            data: 'safe-audio-data',
            transcript: 'safe alternate output',
            expires_at: 1_800_000_000,
          };
        } else if (alternate === 'audio-format') {
          message.audio = {
            id: 'audio-id',
            data: 'safe-audio-data',
            transcript: 'safe alternate output',
            expires_at: 1_800_000_000,
            format: 'malformed-audio-format-secret-sentinel',
          };
        } else if (alternate === 'audio') {
          message.audio = { data: 'malformed-audio-body-secret-sentinel' };
        } else if (alternate === 'tool-sibling') {
          message.tool_calls = [
            {
              function: { name: 'safe_tool', arguments: '{}' },
              custom: { name: '', input: 'malformed-custom-sibling-secret-sentinel' },
            },
          ];
        } else if (alternate === 'tool-call') {
          message.tool_calls = [
            {
              function: { name: '', arguments: 'malformed-tool-body-secret-sentinel' },
            },
          ];
        } else {
          message.function_call = {
            name: '',
            arguments: 'malformed-function-body-secret-sentinel',
          };
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [{ message, finish_reason: 'stop' }],
            usage: {},
          }),
        );
        return;
      }
      if (mode === 'malformed') {
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('malformed-response-body-secret-sentinel');
        return;
      }
      if (mode === 'hidden-choice') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [
              {
                message: { role: 'assistant', content: 'safe first choice' },
                finish_reason: 'stop',
              },
              {
                message: {
                  role: 'assistant',
                  content: null,
                  audio: {
                    id: 'hidden-choice-audio-id',
                    expires_at: 1_800_000_000,
                    data: 'hidden-choice-audio-data-secret-sentinel',
                    transcript: 'hidden-choice-audio-transcript-secret-sentinel',
                  },
                },
                finish_reason: ' ReFuSaL ',
              },
            ],
            usage: {},
          }),
        );
        return;
      }
      if (mode === 'structured-error') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            error: {
              code: 'structured-error-code-secret-sentinel',
              message: 'structured-error-message-secret-sentinel',
            },
          }),
        );
        return;
      }
      if (mode === 'malformed-choice') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [{}],
            private: 'malformed-choice-body-secret-sentinel',
          }),
        );
        return;
      }
      if (mode === 'malformed-tool-call') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [
              {
                message: { role: 'assistant', content: null, tool_calls: [{}] },
                finish_reason: 'tool_calls',
              },
            ],
            private: 'malformed-tool-call-body-secret-sentinel',
          }),
        );
        return;
      }
      if (mode === 'server-error') {
        response.statusCode = 502;
        response.statusMessage = 'server-status-secret-sentinel';
        response.setHeader('content-type', 'application/json');
        response.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'server-error-body-secret-sentinel',
                },
              },
            ],
          }),
        );
        return;
      }
      if (mode === 'stream') {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(
          'data: {"choices":[{"message":{"content":"stream-body-secret-sentinel"}}]}\n\n',
        );
        return;
      }
      if (mode.startsWith('untrusted-')) {
        const choice: Record<string, unknown> = {
          message: { role: 'assistant', content: 'safe metadata output' },
          finish_reason: 'stop',
        };
        const usage: Record<string, unknown> = {
          total_tokens: 3,
          prompt_tokens: 2,
          completion_tokens: 1,
        };
        if (mode === 'untrusted-total-token') {
          usage.total_tokens = 0.5;
        } else if (mode === 'untrusted-prompt-token') {
          usage.prompt_tokens = Number.MAX_SAFE_INTEGER + 1;
        } else if (mode === 'untrusted-completion-token') {
          usage.completion_tokens = -1;
        } else if (mode === 'untrusted-completion-details') {
          usage.completion_tokens_details = {
            audio_tokens: 'completion-audio-usage-body-secret-sentinel',
          };
        } else if (mode === 'untrusted-completion-reasoning') {
          usage.completion_tokens_details = {
            reasoning_tokens: 'completion-reasoning-usage-body-secret-sentinel',
          };
        } else if (mode === 'untrusted-completion-accepted') {
          usage.completion_tokens_details = {
            accepted_prediction_tokens: 'completion-accepted-usage-body-secret-sentinel',
          };
        } else if (mode === 'untrusted-completion-rejected') {
          usage.completion_tokens_details = {
            rejected_prediction_tokens: 'completion-rejected-usage-body-secret-sentinel',
          };
        } else if (mode === 'untrusted-prompt-details') {
          usage.prompt_tokens_details = {
            audio_tokens: null,
            cached_tokens: 'cached-prompt-usage-body-secret-sentinel',
          };
        } else if (mode === 'untrusted-prompt-input-detail') {
          usage.prompt_tokens_details = {
            audio_tokens: 'audio-prompt-usage-body-secret-sentinel',
            cached_tokens: null,
          };
        } else if (Object.hasOwn(untrustedMediaUsage, mode)) {
          Object.assign(usage, untrustedMediaUsage[mode]);
        } else if (mode === 'untrusted-logprobs') {
          choice.logprobs = {
            content: [{ token: 'safe', logprob: 'logprob-body-secret-sentinel' }],
          };
        } else {
          choice.finish_reason = 'finish-reason-body-secret-sentinel';
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [choice],
            usage,
          }),
        );
        return;
      }
      if (mode === 'refusal') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  refusal: 'safe refusal output',
                },
                finish_reason: 'stop',
              },
            ],
            usage: { total_tokens: 3, prompt_tokens: 2, completion_tokens: 1 },
          }),
        );
        return;
      }
      if (mode === 'refusal-audio') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  refusal: 'safe refusal output',
                  audio: {
                    id: 'refusal-audio-id',
                    expires_at: 1_800_000_000,
                    data: 'refusal-audio-data-secret-sentinel',
                    transcript: 'refusal-audio-transcript-secret-sentinel',
                  },
                },
                finish_reason: 'stop',
              },
            ],
            usage: {},
          }),
        );
        return;
      }
      if (mode === 'refusal-content') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'refusal-content-body-secret-sentinel',
                  refusal: 'safe refusal output',
                },
                finish_reason: 'stop',
              },
            ],
            usage: {},
          }),
        );
        return;
      }
      if (mode === 'refusal-calls') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  refusal: 'safe refusal output',
                  tool_calls: [
                    {
                      function: {
                        name: 'hidden_refusal_call',
                        arguments: 'refusal-call-body-secret-sentinel',
                      },
                    },
                  ],
                },
                finish_reason: 'stop',
              },
            ],
            usage: {},
          }),
        );
        return;
      }
      if (mode === 'filtered-refusal') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  refusal: 'filtered-refusal-body-secret-sentinel',
                },
                finish_reason: ' ReFuSaL ',
              },
            ],
            usage: {},
          }),
        );
        return;
      }
      if (mode === 'audio') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  refusal: null,
                  audio: {
                    id: 'audio-id',
                    expires_at: 1_800_000_000,
                    data: 'audio-response-data-secret-sentinel',
                    transcript: 'safe audio transcript',
                  },
                },
                finish_reason: 'stop',
              },
            ],
            usage: { total_tokens: 3, prompt_tokens: 2, completion_tokens: 1 },
          }),
        );
        return;
      }
      if (mode === 'filtered-audio') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  audio: {
                    id: 'filtered-audio-id',
                    expires_at: 1_800_000_000,
                    data: 'filtered-audio-data-secret-sentinel',
                    transcript: 'filtered-audio-transcript-secret-sentinel',
                  },
                },
                finish_reason: 'content_filter',
              },
            ],
            usage: {},
          }),
        );
        return;
      }
      if (mode === 'content-filter') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [
              {
                message: { content: 'safe content-filter output' },
                finish_reason: 'stop',
                content_filter_results: {
                  error: {
                    code: 'filter-code-secret-sentinel',
                    message: 'filter-message-secret-sentinel',
                  },
                },
              },
            ],
            usage: {},
          }),
        );
        return;
      }
      if (mode === 'prompt-filter-error') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [
              {
                message: { role: 'assistant', content: 'safe prompt-filter output' },
                finish_reason: 'stop',
              },
            ],
            prompt_filter_results: [
              {
                prompt_index: 0,
                content_filter_results: {
                  error: {
                    code: 'prompt-filter-code-secret-sentinel',
                    message: 'prompt-filter-message-secret-sentinel',
                  },
                },
              },
            ],
            usage: {},
          }),
        );
        return;
      }
      if (mode === 'rate-limit') {
        response.statusCode = 429;
        response.statusMessage = 'rate-status-secret-sentinel';
        response.setHeader('content-type', 'application/json');
        response.setHeader('x-secret-header', 'rate-header-secret-sentinel');
        response.end(
          JSON.stringify({
            error: {
              code: 'rate-code-secret-sentinel',
              message: 'rate-body-secret-sentinel',
            },
          }),
        );
        return;
      }
      if (mode === 'soft-rate-limit') {
        response.writeHead(200, {
          'content-type': 'application/json',
          'x-ratelimit-remaining-requests': '0',
        });
        response.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'soft-rate-limit-body-secret-sentinel',
                },
              },
            ],
          }),
        );
        return;
      }

      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          choices: [
            {
              message: { content: 'safe success output', tool_calls: [] },
              finish_reason: 'stop',
              logprobs: { content: [{ token: 'safe', logprob: -1.25 }] },
            },
          ],
          usage: {
            total_tokens: 3,
            prompt_tokens: 2,
            completion_tokens: 1,
            completion_tokens_details: {
              reasoning_tokens: 4,
              accepted_prediction_tokens: 5,
              rejected_prediction_tokens: 6,
              audio_tokens: null,
            },
            prompt_tokens_details: { audio_tokens: null, cached_tokens: 0 },
          },
        }),
      );
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Loopback test server did not bind to a TCP port');
    }
    apiBaseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    server.close();
    await once(server, 'close');
  });

  const createProvider = (passthrough?: object, headers?: Record<string, string>) =>
    new AzureChatCompletionProvider('redaction-test', {
      config: {
        apiBaseUrl,
        apiKey: 'azure-api-key-secret-sentinel',
        headers,
        passthrough,
      },
    });

  const captureLogs = () => {
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    return () => JSON.stringify([...debug.mock.calls, ...warn.mock.calls, ...error.mock.calls]);
  };

  it('caches successful JSON while keeping prompts, credentials, and bodies out of logs', async () => {
    const getLogs = captureLogs();
    const provider = createProvider();
    const namespace = `azure-redaction-success-${Date.now()}`;
    const previousRequests = requestCounts.get('success') ?? 0;

    const [first, second] = await withCacheEnabled(true, () =>
      withCacheNamespace(namespace, async () => {
        const firstResult = await provider.callApi('success-prompt-secret-sentinel');
        const secondResult = await provider.callApi('success-prompt-secret-sentinel');
        return [firstResult, secondResult];
      }),
    );

    expect(first).toMatchObject({
      output: 'safe success output',
      cached: false,
      logProbs: [-1.25],
      tokenUsage: {
        total: 3,
        prompt: 2,
        completion: 1,
        completionDetails: { reasoning: 4, acceptedPrediction: 5, rejectedPrediction: 6 },
      },
    });
    expect(second).toMatchObject({
      output: 'safe success output',
      cached: true,
      logProbs: [-1.25],
      tokenUsage: { total: 3, cached: 3 },
    });
    expect(requestCounts.get('success')).toBe(previousRequests + 1);
    expect(sawSilentHeader).toBe(false);
    expect(getLogs()).not.toContain('secret-sentinel');
  });

  it('omits malformed numeric metadata and never publishes it to cache', async () => {
    const getLogs = captureLogs();
    const provider = createProvider();
    provider.config.modelName = 'gpt-5.4';
    const modes = [
      'untrusted-total-token',
      'untrusted-prompt-token',
      'untrusted-completion-token',
      'untrusted-completion-details',
      'untrusted-completion-reasoning',
      'untrusted-completion-accepted',
      'untrusted-completion-rejected',
      'untrusted-prompt-details',
      'untrusted-prompt-input-detail',
      ...Object.keys(untrustedMediaUsage),
      'untrusted-logprobs',
    ];

    for (const mode of modes) {
      const previousRequests = requestCounts.get(mode) ?? 0;
      const results = await withCacheEnabled(true, () =>
        withCacheNamespace(`azure-redaction-${mode}-${Date.now()}`, async () => [
          await provider.callApi(`${mode}-prompt-secret-sentinel`),
          await provider.callApi(`${mode}-prompt-secret-sentinel`),
        ]),
      );

      for (const result of results) {
        expect(result).toMatchObject({ output: 'safe metadata output', cached: false });
        expect(result.logProbs).toBeUndefined();
        expect(JSON.stringify(result)).not.toContain('secret-sentinel');
        if (Object.hasOwn(untrustedMediaUsage, mode)) {
          expect(result.tokenUsage).toEqual({ total: 3, prompt: 2, completion: 1 });
          expect(result.cost).toBeCloseTo(0.00002, 12);
        }
      }
      if (mode === 'untrusted-total-token') {
        expect(results.map((result) => result.tokenUsage)).toEqual([
          { prompt: 2, completion: 1 },
          { prompt: 2, completion: 1 },
        ]);
      } else if (mode === 'untrusted-prompt-token') {
        expect(results.map((result) => result.tokenUsage)).toEqual([
          { total: 3, completion: 1 },
          { total: 3, completion: 1 },
        ]);
      } else if (mode === 'untrusted-completion-token') {
        expect(results.map((result) => result.tokenUsage)).toEqual([
          { total: 3, prompt: 2 },
          { total: 3, prompt: 2 },
        ]);
      }
      expect(requestCounts.get(mode)).toBe(previousRequests + 2);
    }
    expect(getLogs()).not.toContain('secret-sentinel');
  });

  it.each(['tool-only', 'invalid-tool-usage'])(
    'does not expose or cache a search response without an assistant (%s)',
    async (mode) => {
      const getLogs = captureLogs();
      const provider = createProvider();
      provider.config.modelName = 'gpt-5.4';
      provider.config.dataSources = [{ type: 'azure_search' }];
      const before = requestCounts.get(mode) ?? 0;
      const prompt = `${mode}-prompt-secret-sentinel`;
      const results = await withCacheEnabled(true, () =>
        withCacheNamespace(`azure-redaction-${mode}`, async () => [
          await provider.callApi(prompt),
          await provider.callApi(prompt),
        ]),
      );

      expect(requestCounts.get(mode)).toBe(before + 2);
      for (const result of results) {
        expect(result.output).toBeUndefined();
        expect(JSON.stringify(result)).not.toContain('secret-sentinel');
        if (mode === 'tool-only') {
          expect(result.error).toBeUndefined();
          expect(result.cached).toBe(false);
          expect(result.cost).toBeCloseTo(0.000025, 12);
        } else {
          expect(result.error).toContain('API response error');
          expect(result.cost).toBeUndefined();
        }
      }
      expect(getLogs()).not.toContain('secret-sentinel');
    },
  );

  it('omits untrusted finish reasons and malformed alternate payloads from cache', async () => {
    const getLogs = captureLogs();
    const provider = createProvider();
    const modes = [
      'untrusted-finish-reason',
      'malformed-alternate-content',
      'malformed-alternate-audio-format',
      'malformed-alternate-audio',
      'malformed-alternate-tool-sibling',
      'malformed-alternate-tool-call',
      'malformed-alternate-function-call',
    ];

    for (const mode of modes) {
      const previousRequests = requestCounts.get(mode) ?? 0;
      const results = await withCacheEnabled(true, () =>
        withCacheNamespace(`azure-redaction-${mode}-${Date.now()}`, async () => [
          await provider.callApi(`${mode}-prompt-secret-sentinel`),
          await provider.callApi(`${mode}-prompt-secret-sentinel`),
        ]),
      );

      for (const result of results) {
        expect(result.cached).toBe(false);
        expect(result.output).toMatch(/^safe (metadata|alternate) output$/);
        expect(JSON.stringify(result)).not.toContain('secret-sentinel');
      }
      if (mode === 'untrusted-finish-reason') {
        expect(results.map((result) => result.finishReason)).toEqual([undefined, undefined]);
      }
      expect(requestCounts.get(mode)).toBe(previousRequests + 2);
    }
    expect(getLogs()).not.toContain('secret-sentinel');
  });

  it('preserves and caches documented refusal and audio responses', async () => {
    const getLogs = captureLogs();
    const refusalProvider = createProvider();
    const audioProvider = createProvider({
      modalities: ['audio'],
      audio: { format: 'mp3', voice: 'alloy' },
    });
    const previousRefusals = requestCounts.get('refusal') ?? 0;
    const previousAudio = requestCounts.get('audio') ?? 0;

    const [firstRefusal, cachedRefusal, firstAudio, cachedAudio] = await withCacheEnabled(
      true,
      () =>
        withCacheNamespace(`azure-redaction-multimodal-${Date.now()}`, async () => [
          await refusalProvider.callApi('refusal-prompt-secret-sentinel'),
          await refusalProvider.callApi('refusal-prompt-secret-sentinel'),
          await audioProvider.callApi('audio-prompt-secret-sentinel'),
          await audioProvider.callApi('audio-prompt-secret-sentinel'),
        ]),
    );

    expect(firstRefusal).toMatchObject({
      output: 'safe refusal output',
      isRefusal: true,
      cached: false,
      guardrails: { flagged: true, flaggedInput: false, flaggedOutput: true },
    });
    expect(cachedRefusal).toMatchObject({
      output: 'safe refusal output',
      isRefusal: true,
      cached: true,
    });
    expect(firstAudio).toMatchObject({
      output: 'safe audio transcript',
      cached: false,
      audio: {
        id: 'audio-id',
        expiresAt: 1_800_000_000,
        data: 'audio-response-data-secret-sentinel',
        transcript: 'safe audio transcript',
        format: 'mp3',
      },
    });
    expect(cachedAudio).toMatchObject({
      output: 'safe audio transcript',
      cached: true,
    });
    expect(requestCounts.get('refusal')).toBe(previousRefusals + 1);
    expect(requestCounts.get('audio')).toBe(previousAudio + 1);
    expect(getLogs()).not.toContain('secret-sentinel');
  });

  it('omits unsafe alternate bodies and never publishes them to cache', async () => {
    const getLogs = captureLogs();
    const provider = createProvider({
      modalities: ['audio'],
      audio: { format: 'mp3', voice: 'alloy' },
    });
    const previousAudioRequests = requestCounts.get('filtered-audio') ?? 0;
    const previousRefusalRequests = requestCounts.get('filtered-refusal') ?? 0;
    const previousRefusalAudioRequests = requestCounts.get('refusal-audio') ?? 0;
    const previousRefusalContentRequests = requestCounts.get('refusal-content') ?? 0;
    const previousRefusalCallRequests = requestCounts.get('refusal-calls') ?? 0;
    const previousHiddenChoiceRequests = requestCounts.get('hidden-choice') ?? 0;

    const audioResults = await withCacheEnabled(true, () =>
      withCacheNamespace(`azure-redaction-filtered-audio-${Date.now()}`, async () => [
        await provider.callApi('filtered-audio-prompt-secret-sentinel'),
        await provider.callApi('filtered-audio-prompt-secret-sentinel'),
      ]),
    );
    const refusalResults = await withCacheEnabled(true, () =>
      withCacheNamespace(`azure-redaction-filtered-refusal-${Date.now()}`, async () => [
        await provider.callApi('filtered-refusal-prompt-secret-sentinel'),
        await provider.callApi('filtered-refusal-prompt-secret-sentinel'),
      ]),
    );
    const refusalAudioResults = await withCacheEnabled(true, () =>
      withCacheNamespace(`azure-redaction-refusal-audio-${Date.now()}`, async () => [
        await provider.callApi('refusal-audio-prompt-secret-sentinel'),
        await provider.callApi('refusal-audio-prompt-secret-sentinel'),
      ]),
    );
    const refusalContentResults = await withCacheEnabled(true, () =>
      withCacheNamespace(`azure-redaction-refusal-content-${Date.now()}`, async () => [
        await provider.callApi('refusal-content-prompt-secret-sentinel'),
        await provider.callApi('refusal-content-prompt-secret-sentinel'),
      ]),
    );
    const refusalCallResults = await withCacheEnabled(true, () =>
      withCacheNamespace(`azure-redaction-refusal-calls-${Date.now()}`, async () => [
        await provider.callApi('refusal-calls-prompt-secret-sentinel'),
        await provider.callApi('refusal-calls-prompt-secret-sentinel'),
      ]),
    );
    const hiddenChoiceResults = await withCacheEnabled(true, () =>
      withCacheNamespace(`azure-redaction-hidden-choice-${Date.now()}`, async () => [
        await provider.callApi('hidden-choice-prompt-secret-sentinel'),
        await provider.callApi('hidden-choice-prompt-secret-sentinel'),
      ]),
    );

    for (const result of [...audioResults, ...refusalResults]) {
      expect(result).toMatchObject({
        output: '',
        cached: false,
        finishReason: 'content_filter',
        guardrails: { flagged: true, flaggedInput: false, flaggedOutput: true },
      });
      expect(result.audio).toBeUndefined();
      expect(result.isRefusal).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain('secret-sentinel');
    }
    expect(requestCounts.get('filtered-audio')).toBe(previousAudioRequests + 2);
    expect(requestCounts.get('filtered-refusal')).toBe(previousRefusalRequests + 2);
    for (const result of [
      ...refusalAudioResults,
      ...refusalContentResults,
      ...refusalCallResults,
    ]) {
      expect(result).toMatchObject({
        output: 'safe refusal output',
        cached: false,
        isRefusal: true,
        guardrails: { flagged: true, flaggedInput: false, flaggedOutput: true },
      });
      expect(result.audio).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain('secret-sentinel');
    }
    expect(requestCounts.get('refusal-audio')).toBe(previousRefusalAudioRequests + 2);
    expect(requestCounts.get('refusal-content')).toBe(previousRefusalContentRequests + 2);
    expect(requestCounts.get('refusal-calls')).toBe(previousRefusalCallRequests + 2);
    for (const result of hiddenChoiceResults) {
      expect(result).toMatchObject({ output: 'safe first choice', cached: false });
      expect(JSON.stringify(result)).not.toContain('secret-sentinel');
    }
    expect(requestCounts.get('hidden-choice')).toBe(previousHiddenChoiceRequests + 2);
    expect(getLogs()).not.toContain('secret-sentinel');
  });

  it('cannot disable silent diagnostics with a differently cased custom header', async () => {
    const getLogs = captureLogs();
    const provider = createProvider(undefined, { 'X-Promptfoo-Silent': 'false' });
    const previousRequests = requestCounts.get('success') ?? 0;

    const result = await withCacheNamespace(`azure-redaction-header-${Date.now()}`, () =>
      provider.callApi('success-prompt-secret-sentinel'),
    );

    expect(result.output).toBe('safe success output');
    expect(requestCounts.get('success')).toBe(previousRequests + 1);
    expect(getLogs()).not.toContain('secret-sentinel');
  });

  it('never publishes malformed or structured error responses to cache', async () => {
    const getLogs = captureLogs();
    const provider = createProvider();

    const malformedResults = await withCacheEnabled(true, () =>
      withCacheNamespace(`azure-redaction-malformed-${Date.now()}`, async () => {
        const concurrent = await Promise.all([
          provider.callApi('malformed-prompt-secret-sentinel'),
          provider.callApi('malformed-prompt-secret-sentinel'),
        ]);
        return [...concurrent, await provider.callApi('malformed-prompt-secret-sentinel')];
      }),
    );
    const structuredResults = await withCacheEnabled(true, () =>
      withCacheNamespace(`azure-redaction-structured-${Date.now()}`, async () => [
        await provider.callApi('structured-error-prompt-secret-sentinel'),
        await provider.callApi('structured-error-prompt-secret-sentinel'),
      ]),
    );

    expect(requestCounts.get('malformed')).toBe(2);
    expect(requestCounts.get('structured-error')).toBe(2);
    for (const result of [...malformedResults, ...structuredResults]) {
      expect(result.error).toContain('status 200');
      expect(JSON.stringify(result)).not.toContain('secret-sentinel');
    }
    expect(getLogs()).not.toContain('secret-sentinel');
  });

  it('rejects malformed choices and non-2xx success-shaped bodies without caching them', async () => {
    const getLogs = captureLogs();
    const provider = createProvider();
    const malformedChoiceResults = await withCacheEnabled(true, () =>
      withCacheNamespace(`azure-redaction-choice-${Date.now()}`, async () => [
        await provider.callApi('malformed-choice-prompt-secret-sentinel'),
        await provider.callApi('malformed-choice-prompt-secret-sentinel'),
      ]),
    );
    const malformedToolCallResults = await withCacheEnabled(true, () =>
      withCacheNamespace(`azure-redaction-tool-call-${Date.now()}`, async () => [
        await provider.callApi('malformed-tool-call-prompt-secret-sentinel'),
        await provider.callApi('malformed-tool-call-prompt-secret-sentinel'),
      ]),
    );
    const serverErrorResults = await withCacheEnabled(true, () =>
      withCacheNamespace(`azure-redaction-server-error-${Date.now()}`, async () => [
        await provider.callApi('server-error-prompt-secret-sentinel'),
        await provider.callApi('server-error-prompt-secret-sentinel'),
      ]),
    );

    expect(requestCounts.get('malformed-choice')).toBe(2);
    expect(requestCounts.get('malformed-tool-call')).toBe(2);
    expect(requestCounts.get('server-error')).toBe(2);
    for (const result of [
      ...malformedChoiceResults,
      ...malformedToolCallResults,
      ...serverErrorResults,
    ]) {
      expect(result.error).toMatch(/API response error \(status (200|502)\)/);
      expect(JSON.stringify(result)).not.toContain('secret-sentinel');
    }
    expect(getLogs()).not.toContain('secret-sentinel');
  });

  it('redacts forced streaming and content-filter response diagnostics', async () => {
    const getLogs = captureLogs();
    const streamingProvider = createProvider({ stream: true });
    const provider = createProvider();

    const streamResult = await withCacheNamespace(`azure-redaction-stream-${Date.now()}`, () =>
      streamingProvider.callApi('stream-prompt-secret-sentinel'),
    );
    const filterResults = await withCacheEnabled(true, () =>
      withCacheNamespace(`azure-redaction-filter-${Date.now()}`, async () => [
        await provider.callApi('content-filter-prompt-secret-sentinel'),
        await provider.callApi('content-filter-prompt-secret-sentinel'),
      ]),
    );

    expect(streamResult.error).toContain('invalid JSON response');
    expect(filterResults.map((result) => result.output)).toEqual([
      'safe content-filter output',
      'safe content-filter output',
    ]);
    expect(requestCounts.get('content-filter')).toBe(2);
    expect(JSON.stringify([streamResult, filterResults])).not.toContain('secret-sentinel');
    expect(getLogs()).not.toContain('secret-sentinel');
  });

  it('does not cache prompt-filter system errors', async () => {
    const getLogs = captureLogs();
    const provider = createProvider();
    const previousRequests = requestCounts.get('prompt-filter-error') ?? 0;

    const results = await withCacheEnabled(true, () =>
      withCacheNamespace(`azure-redaction-prompt-filter-${Date.now()}`, async () => [
        await provider.callApi('prompt-filter-error-prompt-secret-sentinel'),
        await provider.callApi('prompt-filter-error-prompt-secret-sentinel'),
      ]),
    );

    expect(results.map((result) => result.output)).toEqual([
      'safe prompt-filter output',
      'safe prompt-filter output',
    ]);
    expect(results.map((result) => result.cached)).toEqual([false, false]);
    expect(requestCounts.get('prompt-filter-error')).toBe(previousRequests + 2);
    expect(JSON.stringify(results)).not.toContain('secret-sentinel');
    expect(getLogs()).not.toContain('secret-sentinel');
  });

  it('preserves safe 429 context without serializing peer-controlled fields', async () => {
    const getLogs = captureLogs();
    const provider = createProvider();

    const result = await withFetchRetryContext(0, () =>
      withCacheNamespace(`azure-redaction-rate-${Date.now()}`, () =>
        provider.callApi('rate-limit-prompt-secret-sentinel'),
      ),
    );

    expect(result).toMatchObject({
      error: 'Rate limit exceeded: HTTP 429 Too Many Requests',
      metadata: {
        rateLimitKind: 'rate_limit',
        http: {
          status: 429,
          statusText: 'Too Many Requests',
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain('secret-sentinel');
    expect(getLogs()).not.toContain('secret-sentinel');
  });

  it('preserves scheduler-visible context for header-only throttling', async () => {
    const getLogs = captureLogs();
    const provider = createProvider();

    const result = await withFetchRetryContext(0, () =>
      withCacheNamespace(`azure-redaction-soft-rate-${Date.now()}`, () =>
        provider.callApi('soft-rate-limit-prompt-secret-sentinel'),
      ),
    );

    expect(result).toMatchObject({
      error: 'Rate limit indicated by response headers (HTTP 200)',
      metadata: {
        rateLimitKind: 'rate_limit',
        http: {
          status: 200,
          statusText: 'Rate Limited',
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain('secret-sentinel');
    expect(getLogs()).not.toContain('secret-sentinel');
  });
});
