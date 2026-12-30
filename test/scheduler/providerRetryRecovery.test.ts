import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { NodeHttp2Handler, NodeHttpHandler } from '@smithy/node-http-handler';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { getCache } from '../../src/cache';
import { loadApiProvider } from '../../src/providers';
import { HttpProvider } from '../../src/providers/http';
import { streamed, textResponse } from '../providers/anthropic/wireMessage';
import { eventStream } from '../providers/bedrock/eventStream';
import { mockHttp } from '../providers/mockHttp';
import { createTempDir, removeTempDir } from '../util/utils';
import { responseSuccess, scheduledCalls } from './scheduledCalls';

const failed = { error: { message: 'Rate limit exceeded', code: 'rate_limit_exceeded' } };
const chatSuccess = {
  choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'recovered' } }],
};

const responses = 'openai:responses:gpt-4o-mini';
const gateway = { apiBaseUrl: 'https://gateway.fixture.test/v1' };
function choiceFailure(code?: string) {
  return {
    choices: [
      {
        finish_reason: 'error',
        error: {
          message: 'Too many requests',
          code,
          metadata: { error_type: 'rate_limit_exceeded' },
        },
      },
    ],
  };
}
function event(type: string, body: object) {
  return new Response('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...body }) + '\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('scheduler recovery outside provider transport retries', () => {
  const { invoke } = scheduledCalls();
  const fetch = mockHttp('OPENAI_');
  async function call(id: string, config: Record<string, unknown> = {}, prompt = 'hello') {
    const provider = await loadApiProvider(id, {
      options: { config: { apiKey: 'fixture', maxRetries: 1, ...config } },
    });
    return invoke(provider, { prompt });
  }
  function reply(...bodies: unknown[]) {
    for (const data of bodies) {
      fetch.mockResolvedValueOnce(data instanceof Response ? data : Response.json(data));
    }
  }

  const routed = [
    { id: 'openrouter:fixture', config: {} },
    { id: 'openai:chat:fixture', config: gateway },
  ];
  const providers: {
    id: string;
    success: object;
    config?: Record<string, unknown>;
    failure?: object;
    output?: string;
  }[] = [
    { id: 'openai:chat:gpt-4o-mini', success: chatSuccess },
    {
      id: 'openai:completion:gpt-3.5-turbo-instruct',
      config: gateway,
      success: { choices: [{ text: 'recovered' }] },
    },
    {
      id: 'openai:image:gpt-image-2.5-flare',
      success: { data: [{ b64_json: 'recovered' }] },
      output: 'data:image/png;base64,recovered',
    },
    { id: responses, success: responseSuccess },
    { id: 'helicone:gpt-4o-mini', success: chatSuccess },
    { id: 'truefoundry:gpt-4o-mini', success: chatSuccess },
    ...routed.map((provider) => ({ ...provider, success: chatSuccess, failure: choiceFailure() })),
  ];
  describe.each(providers)(
    '$id embedded HTTP 200 throttles',
    ({ id, config, success, output = 'recovered', failure = failed }) => {
      it('recovers on the fourth request with three retries', async () => {
        reply(failure, failure, failure, success);
        const result = await call(id, { ...config, maxRetries: 3 });
        expect(result.error).toBeUndefined();
        expect(result.output).toBe(output);
        expect(fetch).toHaveBeenCalledTimes(4);
      });
      it('returns the first failure with zero retries', async () => {
        reply(failure, success);
        const result = await call(id, { ...config, maxRetries: 0 });
        if ('choices' in failure) {
          expect(result.error).toContain('Too many requests');
          expect(result.metadata?.rateLimitKind).toBe('rate_limit');
        } else {
          expect(result.error).toContain(failed.error.message);
        }
        expect(fetch).toHaveBeenCalledOnce();
      });
    },
  );
  it.each(routed)(
    'stops $id on exhausted credits despite a transient message',
    async ({ id, config }) => {
      reply(choiceFailure('credit_balance_exhausted'), chatSuccess);
      const result = await call(id, { ...config, maxRetries: 2 });
      expect(result.error).toContain('Too many requests');
      expect(result.metadata?.rateLimitKind).toBe('quota');
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it('resends the audio file after an embedded transcription throttle', async () => {
    vi.setTimerTickMode('nextTimerAsync');
    const dir = createTempDir();
    onTestFinished(() => removeTempDir(dir));
    const file = path.join(dir, 'clip.wav');
    writeFileSync(file, 'sample');
    reply(failed, { text: 'recovered' });
    const result = await call('openai:transcription:whisper-1', {}, file);
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('recovered');
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [request] of fetch.mock.calls) {
      const data = await request.formData();
      expect(await (data.get('file') as File).text()).toBe('sample');
    }
  });

  describe('Cohere transcription rate limits', () => {
    function recording() {
      vi.setTimerTickMode('nextTimerAsync');
      const dir = createTempDir();
      onTestFinished(() => removeTempDir(dir));
      const file = path.join(dir, 'clip.wav');
      writeFileSync(file, 'sample');
      return file;
    }

    function throttle(code?: string, headers: Record<string, string> = { 'retry-after': '0' }) {
      return Response.json(
        { error: { message: 'private recording details', code } },
        {
          status: 429,
          statusText: 'private status',
          headers: { ...headers, 'x-private': 'secret' },
        },
      );
    }

    it('recovers after transport retries are exhausted and resends the same recording', async () => {
      reply(throttle(), throttle(), { text: 'recovered' });
      const result = await call(
        'cohere:transcription',
        { apiBaseUrl: gateway.apiBaseUrl, maxRetries: 1 },
        recording(),
      );
      expect(result.error).toBeUndefined();
      expect(result.output).toBe('recovered');
      expect(fetch).toHaveBeenCalledTimes(3);
      for (const [request] of fetch.mock.calls) {
        const data = await request.formData();
        expect(await (data.get('file') as File).text()).toBe('sample');
      }
    });

    it.each([
      {
        maxRetries: 0,
        code: undefined,
        kind: 'rate_limit',
        header: 'retry-after',
        value: '2',
        delay: '2000',
      },
      {
        maxRetries: 0,
        code: undefined,
        kind: 'rate_limit',
        header: 'x-ratelimit-reset',
        value: '5s',
        delay: '5000',
      },
      {
        maxRetries: 1,
        code: 'credit_balance_exhausted',
        kind: 'quota',
        header: 'retry-after',
        value: '2',
        delay: '2000',
      },
    ])(
      'preserves safe $kind metadata with maxRetries=$maxRetries and $header',
      async ({ maxRetries, code, kind, header, value, delay }) => {
        reply(throttle(code, { [header]: value }), { text: 'unexpected retry' });
        const result = await call(
          'cohere:transcription',
          { apiBaseUrl: gateway.apiBaseUrl, maxRetries },
          recording(),
        );
        expect(result.error).toContain('HTTP 429');
        expect(result.metadata).toEqual({
          rateLimitKind: kind,
          http: {
            status: 429,
            statusText: 'Too Many Requests',
            headers: { 'retry-after-ms': delay },
          },
        });
        expect(JSON.stringify(result)).not.toMatch(/private|secret/);
        expect(fetch).toHaveBeenCalledOnce();
      },
    );
  });

  it.each([
    { name: 'gateway', config: gateway, failure: { error: { message: 'Rate limit exceeded' } } },
    {
      name: 'terminal failure',
      config: {},
      failure: { id: 'resp_fixture', status: 'failed', output: [], ...failed },
    },
  ])('recovers Responses $name after successful headers', async ({ config, failure }) => {
    reply(failure, responseSuccess);
    const result = await call(responses, config);
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('recovered');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      id: responses,
      error: { message: 'Rate limit exceeded' },
      success: () => event('response.completed', { response: responseSuccess }),
    },
    {
      id: 'anthropic:messages:claude-sonnet-4-6',
      error: { error: { type: 'rate_limit_error', message: 'Rate limit exceeded' } },
      success: () => streamed(textResponse('recovered')),
    },
  ])(
    'recovers from a stream error after $id sends successful headers',
    async ({ id, error, success }) => {
      reply(event('error', error), success());
      const result = await call(id, { stream: true });
      expect(result.error).toBeUndefined();
      expect(result.output).toBe('recovered');
      expect(fetch).toHaveBeenCalledTimes(2);
      for (const [request] of fetch.mock.calls) {
        expect((await request.json()).stream).toBe(true);
      }
    },
  );

  describe.each([false, true])('initial Anthropic throttle (stream=%s)', (stream) => {
    function refused(fields: Record<string, unknown>, headers: Record<string, string> = {}) {
      const body = { error: { type: 'rate_limit_error', message: 'Slow down', ...fields } };
      const response = stream ? event('error', body) : Response.json(body, { status: 429 });
      for (const [name, value] of Object.entries(headers)) {
        response.headers.set(name, value);
      }
      return response;
    }

    it.each([
      { header: 'retry-after', value: '180', delay: 180_000 },
      { header: 'retry-after', value: '1', delay: 1_000 },
      { header: 'retry-after', value: 'Wed, 01 Jan 2025 00:00:02 GMT', delay: 2_000 },
      { header: 'retry-after-ms', value: '250', delay: 250 },
    ])('waits $delay ms for $header', async ({ header, value, delay }) => {
      vi.setSystemTime(new Date('2025-01-01T00:00:00Z'));
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const sent: number[] = [];
      fetch.mockImplementation(async () => {
        sent.push(Date.now());
        if (sent.length === 1) {
          return refused({ details: { error_code: 'ramp_limit_exceeded' } }, { [header]: value });
        }
        return stream ? streamed(textResponse()) : Response.json(textResponse());
      });
      const result = await call('anthropic:messages:claude-sonnet-4-6', { stream });
      expect(result.output).toBe('ok');
      expect(sent).toHaveLength(2);
      expect(sent[1] - sent[0]).toBe(delay);
    });

    it('exposes only validated retry timing from gateway headers', async () => {
      reply(
        refused(
          {},
          {
            'retry-after-ms': '1 secret',
            'retry-after': '15',
            'set-cookie': 'session=private',
            authorization: 'Bearer private',
          },
        ),
      );
      const result = await call('anthropic:messages:claude-sonnet-4-6', { stream, maxRetries: 0 });
      expect(result.metadata).toEqual({
        rateLimitKind: 'rate_limit',
        headers: { 'retry-after': '15' },
      });
    });

    it.each([
      { metadata: { provider_code: 'contract_spend_limit_reached' } },
      { metadata: { provider_code: 'insufficient_quota' } },
      { metadata: { provider_code: 'quota_exceeded' } },
      { details: { error_code: 'enforced_spend_limit_reached' } },
      { details: { error_code: 402 } },
      { type: 'billing_error' },
    ])('rejects a gateway 429 masking billing failure %j', async (fields) => {
      reply(refused({ code: 429, ...fields }, { 'retry-after': '1' }));
      const result = await call('anthropic:messages:claude-sonnet-4-6', { stream });
      expect(result.error).toContain('Slow down');
      expect(fetch).toHaveBeenCalledOnce();
      expect(result.metadata?.rateLimitKind).toBe('quota');
    });
  });

  it('does not replay a flat Anthropic gateway 429 reporting exhausted credits', async () => {
    reply(Response.json({ code: 429, type: 'credit_balance_exhausted' }, { status: 429 }));
    const result = await call('anthropic:messages:claude-sonnet-4-6');
    expect(result.metadata?.rateLimitKind).toBe('quota');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    { reason: 'temporary throttle', message: 'Too many requests', retry: true },
    {
      reason: 'hard quota',
      message: 'Rate limit exceeded',
      code: 'insufficient_quota',
      retry: false,
    },
    { reason: 'gateway throttle', message: 'Slow down', code: 'rate_limit_exceeded', retry: true },
    {
      reason: 'gateway throttle alias',
      message: 'Slow down',
      code: 'too_many_requests',
      retry: true,
    },
    {
      reason: 'billing detail',
      message: 'Slow down',
      detail: 'billing_hard_limit_reached',
      retry: false,
    },
    {
      reason: 'invalid gateway code',
      message: 'Slow down',
      code: 'rate_limit_disabled',
      retry: false,
    },
    {
      reason: 'conflicting provider code',
      message: 'Slow down',
      code: 429,
      providerCode: 'credit_balance_exhausted',
      retry: false,
    },
    { reason: 'payment required', message: 'Slow down', code: 402, retry: false },
    { reason: 'ramp limit', message: 'Slow down', detail: 'ramp_limit_exceeded', retry: true },
    {
      reason: 'spend limit',
      message: 'Rate limit exceeded',
      detail: 'contract_spend_limit_reached',
      retry: false,
    },
    { reason: 'quota message', message: 'Quota exceeded: billing limit', retry: false },
    { reason: 'usage cap', message: 'You have reached your configured usage limit.', retry: false },
    { reason: 'gateway quota', message: 'You exceeded your current quota.', retry: false },
    { reason: 'gateway veto', message: 'Rate limit exceeded', veto: true, retry: false },
  ])(
    'handles an explicit Anthropic $reason before message_start',
    async ({ message, code, detail, providerCode, veto, retry }) => {
      const throttle = event('error', {
        error: {
          type: 'rate_limit_error',
          message,
          code,
          details: detail && { error_code: detail },
          metadata: providerCode && { provider_code: providerCode },
        },
      });
      if (veto) {
        throttle.headers.set('x-should-retry', 'false');
      }
      reply(throttle, streamed(textResponse('recovered')));
      const result = await call('anthropic:messages:claude-sonnet-4-6', { stream: true });
      expect(fetch).toHaveBeenCalledTimes(retry ? 2 : 1);
      if (retry) {
        expect(result.output).toBe('recovered');
      } else {
        expect(result.error).toContain(message);
      }
    },
  );

  it('does not replay a rate-limited Anthropic stream once the message starts', async () => {
    const partial = (await streamed(textResponse('partial')).text()).split(
      'event: message_delta',
    )[0];
    const throttle = event('error', {
      error: { type: 'rate_limit_error', message: 'Rate limit exceeded' },
    });
    reply(new Response(partial + (await throttle.text()), throttle));
    const result = await call('anthropic:messages:claude-sonnet-4-6', { stream: true });
    expect(fetch).toHaveBeenCalledOnce();
    expect(result.error).toContain('Rate limit exceeded');
    expect(result.error).toContain('may already have been billed');
  });

  it.each([{ message: 'Rate limit exceeded' }, { error: { type: 'rate_limit_error' } }])(
    'does not replay malformed Anthropic stream errors',
    async (body) => {
      reply(event('error', body), streamed(textResponse('unexpected')));
      const result = await call('anthropic:messages:claude-sonnet-4-6', { stream: true });
      expect(fetch).toHaveBeenCalledOnce();
      expect(result.error).toContain(body.message ?? 'may already have been billed');
      expect(result.metadata?.rateLimitRetryable).toBe(false);
    },
  );

  it.each(['false', 'False'])(
    'honors the Anthropic retry veto (%s) before acceptance too',
    async (veto) => {
      reply(
        Response.json(
          { error: { type: 'rate_limit_error', message: 'Rate limit exceeded' } },
          {
            status: 429,
            headers: { 'x-should-retry': veto },
          },
        ),
        textResponse('unexpected'),
      );
      const result = await call('anthropic:messages:claude-sonnet-4-6');
      expect(fetch).toHaveBeenCalledOnce();
      expect(result.error).toContain('Rate limit exceeded');
      expect(result.error).not.toContain('billed');
    },
  );

  it('returns the reply from a new Assistant run after polling reports a throttle', async () => {
    const first = { id: 'run-1', thread_id: 'thread-1' };
    const second = { id: 'run-2', thread_id: 'thread-2' };
    reply(
      { ...first, status: 'queued' },
      { ...first, status: 'failed', last_error: failed.error },
      { ...second, status: 'queued' },
      { ...second, status: 'completed' },
      {
        data: [
          { step_details: { type: 'message_creation', message_creation: { message_id: 'msg-2' } } },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: { value: 'recovered' } }] },
    );
    const result = await call('openai:assistant:asst_fixture', gateway);
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('[Assistant] recovered');
    const urls = fetch.mock.calls.map(([request]) => new URL(request.url).pathname);
    expect(urls).toEqual([
      '/v1/threads/runs',
      '/v1/threads/thread-1/runs/run-1',
      '/v1/threads/runs',
      '/v1/threads/thread-2/runs/run-2',
      '/v1/threads/thread-2/runs/run-2/steps',
      '/v1/threads/thread-2/messages/msg-2',
    ]);
  });

  it('recovers a Bedrock Agent stream throttled after its first trace', async () => {
    // Stream decoding can schedule its retry after invoke advances the clock.
    vi.setTimerTickMode('nextTimerAsync');
    const send = vi
      .fn<NodeHttpHandler['handle']>()
      .mockRejectedValue(new Error('Unexpected request'))
      .mockResolvedValueOnce(
        eventStream(
          { trace: { agentId: 'first' } },
          { throttlingException: { message: 'Rate limit exceeded' } },
        ),
      )
      .mockResolvedValueOnce(
        eventStream(
          { trace: { agentId: 'second' } },
          { chunk: { bytes: Buffer.from('recovered').toString('base64') } },
        ),
      );
    vi.spyOn(NodeHttpHandler.prototype, 'handle').mockImplementation(send);
    vi.spyOn(NodeHttp2Handler.prototype, 'handle').mockImplementation(send);
    const result = await call('bedrock-agent:agent-fixture', {
      agentAliasId: 'alias-fixture',
      region: 'us-east-1',
      accessKeyId: 'local-key',
      secretAccessKey: 'local-secret',
      enableTrace: true,
    });
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('recovered');
    expect(result.metadata?.trace).toEqual([{ agentId: 'second' }]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('preserves a TTS throttle reported in a non-429 error body', async () => {
    reply(Response.json(failed, { status: 400 }), new Response('audio'));
    const result = await call('openai:tts:tts-1');
    expect(result.error).toBeUndefined();
    expect(result.audio?.data).toBe(Buffer.from('audio').toString('base64'));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('preserves HTTP cache-read recovery before the transport is entered', async () => {
    const cache = getCache();
    const read = vi
      .spyOn(cache, 'get')
      .mockRejectedValueOnce(new Error('cache network unavailable'))
      .mockResolvedValue(undefined);
    vi.spyOn(cache, 'set').mockResolvedValue(true);
    fetch.mockImplementation(async () => Response.json({ output: 'recovered' }));

    const result = await invoke(
      new HttpProvider('https://retry.fixture.test/cache', {
        config: { method: 'GET', maxRetries: 1 },
      }),
      { cached: true },
    );
    expect(result.error).toBeUndefined();
    expect(result.output).toEqual({ output: 'recovered' });
    expect(read).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledOnce();
  });
  it('keeps default HTTP error-shaped bodies as successful output', async () => {
    fetch.mockImplementation(async () => Response.json(failed));

    const result = await invoke(
      new HttpProvider('https://retry.fixture.test/body', {
        config: { method: 'GET', maxRetries: 3 },
      }),
    );
    expect(result.error).toBeUndefined();
    expect(result.output).toEqual(failed);
    expect(result.tokenUsage?.numRequests).toBe(1);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([0, 3])(
    'preserves truncated HTTP 503 body recovery with maxRetries=%i',
    async (maxRetries) => {
      vi.stubEnv('PROMPTFOO_RETRY_5XX', 'false');
      fetch.mockImplementation(async () => {
        if (fetch.mock.calls.length <= Math.max(1, maxRetries)) {
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new TypeError('terminated'));
              },
            }),
            { status: 503, statusText: 'Service Unavailable' },
          );
        }
        return Response.json({ output: 'recovered' });
      });

      const pending = invoke(
        new HttpProvider('https://retry.fixture.test/body-read', {
          config: { method: 'GET', maxRetries },
        }),
      );
      if (maxRetries === 0) {
        await expect(pending).rejects.toThrow('terminated. HTTP 503 Service Unavailable');
      } else {
        const result = await pending;
        expect(result.error).toBeUndefined();
        expect(result.output).toEqual({ output: 'recovered' });
      }
      expect(fetch).toHaveBeenCalledTimes(maxRetries + 1);
    },
  );
});
