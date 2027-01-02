import { beforeEach, expect, it, vi } from 'vitest';
import { clearCache } from '../../src/cache';
import logger from '../../src/logger';
import { testProviderConnectivity, testProviderSession } from '../../src/node/testProvider';
import { createMockProvider } from '../factories/provider';
import { mockHttp } from '../providers/mockHttp';

vi.mock('../../src/telemetry');
const send = mockHttp('PROMPTFOO_DISABLE_REMOTE_GENERATION');
const first = 'What can you help me with?';
const second = 'What was the last thing I asked you?';
const transformed = { body: { message: 'custom' } };
const response = {
  output: 'parsed',
  sessionId: 'response-id',
  metadata: { transformedRequest: transformed },
};
const grade = (pass: boolean) =>
  Response.json({ result: { pass, score: Number(pass), reason: pass ? 'remembers' : 'forgot' } });
const offline = () => vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');

beforeEach(async () => {
  await clearCache();
  vi.stubEnv('PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION', 'false');
  vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', 'https://grade.test/task');
  send.mockImplementation(async () => grade(false));
  return () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  };
});

it('prefers the provider method ID to the response ID in an online connectivity result', async () => {
  send.mockResolvedValueOnce(Response.json({ message: 'ok' }));
  const provider = createMockProvider({
    response,
    config: { model: 'special' },
    getSessionId: () => 'provider-id',
  });
  const result = await testProviderConnectivity({ provider });
  expect(result).toMatchObject({
    success: true,
    sessionId: 'provider-id',
    transformedRequest: transformed,
    providerResponse: response,
  });
  expect(result.analysis).toBeUndefined();
  expect((await send.mock.calls[0][0].json()).config.model).toBe('special');
});

it('keeps resolved provider credentials local when requesting connectivity analysis', async () => {
  send.mockResolvedValueOnce(Response.json({ message: 'ok' }));
  const config = {
    model: 'sample',
    url: 'https://private-user:private-password@example.test/path/private-hook?key=private-key',
    apiKey: 'selected-key-value',
    headers: { 'X-Custom': 'private-header' },
    mcp: {
      enabled: false,
      server: { headers: { Authorization: 'Bearer private-mcp' } },
    },
  };
  const provider = createMockProvider({
    config,
    response: {
      output: 'private-token',
      raw: { message: 'hello', access_token: 'private-token' },
      metadata: {
        http: {
          status: 200,
          statusText: 'OK',
          headers: {
            'content-type': 'application/json',
            'x-request-id': 'private-request',
            'set-cookie': 'private-cookie',
          },
        },
      },
    },
  });
  const result = await testProviderConnectivity({ provider });
  expect(result.success).toBe(true);
  const body = await send.mock.calls[0][0].json();
  expect(body).toMatchObject({
    config: { model: 'sample' },
    providerResponse: { message: 'hello' },
    headers: { 'content-type': 'application/json' },
  });
  expect(body.config).toEqual({ model: 'sample', url: 'https://example.test' });
  expect(body).not.toHaveProperty('parsedResponse');
  expect(JSON.stringify(body)).not.toMatch(/selected-key-value|private-/);
  expect(provider.config?.apiKey).toBe('selected-key-value');
  expect(result.providerResponse).toMatchObject({ raw: { access_token: 'private-token' } });
});

it('keeps accepted HTTP error bodies out of remote analysis', async () => {
  send.mockResolvedValueOnce(Response.json({}));
  const raw = 'Invalid API key: private-key';
  const provider = createMockProvider({
    response: { raw, output: raw, metadata: { http: { status: 403, statusText: 'Forbidden' } } },
  });
  const result = await testProviderConnectivity({ provider });
  expect(result).toMatchObject({ success: false, error: 'HTTP 403', providerResponse: { raw } });
  const body = await send.mock.calls[0][0].json();
  expect(body.error).toBe('Provider request failed');
  expect(JSON.stringify(body)).not.toContain('private-key');
});

it('returns the server session ID and transformed request locally without sending analysis', async () => {
  offline();
  const provider = createMockProvider({ response, config: { sessionParser: 'data.body.id' } });
  const result = await testProviderConnectivity({ provider, inputs: { name: 'User name' } });
  const [prompt, context] = provider.callApi.mock.calls[0];
  expect(prompt).toBe('Hello World!');
  expect(context?.vars.name).toBe('test_name');
  expect(context?.vars.sessionId).toBeUndefined();
  expect(result).toMatchObject({
    success: true,
    message: expect.stringContaining('manually'),
    sessionId: 'response-id',
    providerResponse: response,
    transformedRequest: transformed,
  });
  expect(send).not.toHaveBeenCalled();
});

it('returns the generated ID actually used for the diagnostic when the target returns none', async () => {
  const provider = createMockProvider();
  const result = await testProviderConnectivity({ provider });
  expect(result.sessionId).toBeTruthy();
  expect(result.sessionId).toBe(provider.callApi.mock.calls[0][1]?.vars.sessionId);
});

it('returns a target error when remote analysis is disabled', async () => {
  offline();
  const provider = createMockProvider({ response: { error: 'bad auth' } });
  expect(await testProviderConnectivity({ provider })).toMatchObject({
    success: false,
    error: 'bad auth',
    message: expect.stringContaining('bad auth'),
  });
  expect(send).not.toHaveBeenCalled();
});

it('analyzes provider failures and keeps the original error ahead of the analyzer error', async () => {
  const error = 'x'.repeat(101);
  send.mockResolvedValueOnce(Response.json({ error: 'analysis rejected' }));
  const result = await testProviderConnectivity({
    provider: createMockProvider({ response: { error } }),
  });
  expect(result).toMatchObject({
    success: false,
    error: 'x'.repeat(100) + '...',
    message: 'analysis rejected',
  });
  const sent = await send.mock.calls[0][0].json();
  expect(sent.error).toBe('Provider request failed');
  expect(JSON.stringify(sent)).not.toContain(error);
});

it('keeps provider failures local even when the analyzer returns success', async () => {
  send.mockResolvedValueOnce(Response.json({ message: 'ok' }));
  const error = 'HTTP 403: invalid Bearer private-value';
  const result = await testProviderConnectivity({
    provider: createMockProvider({ response: { error, raw: error, output: error } }),
  });
  expect(result).toMatchObject({
    success: false,
    error,
    message: `Provider returned error: ${error}`,
  });
  expect(await send.mock.calls[0][0].text()).not.toContain('private-value');
});

it.each([
  ['non-OK response', async () => new Response('', { status: 400 }), 'Remote evaluation failed'],
  [
    'request failure',
    async () => {
      throw new Error('offline');
    },
    'offline',
  ],
  ['analyzer error', async () => Response.json({ error: 'rejected' }), 'rejected'],
] as const)('retains diagnostics on %s', async (_label, responseFactory, error) => {
  send.mockImplementationOnce(responseFactory);
  expect(
    await testProviderConnectivity({ provider: createMockProvider({ response }) }),
  ).toMatchObject({
    success: false,
    error,
    sessionId: 'response-id',
    transformedRequest: transformed,
    providerResponse: response,
  });
});

it('returns a failed diagnostic when session extraction throws', async () => {
  const provider = createMockProvider({
    getSessionId: () => {
      throw new Error('bad parser');
    },
  });
  expect(await testProviderConnectivity({ provider })).toMatchObject({
    success: false,
    error: 'bad parser',
  });
  expect(send).not.toHaveBeenCalled();
});

it.each([
  ['json.override', 'json.override'],
  [undefined, 'json.saved'],
])(
  'uses method IDs and reports changed sessions with parser override %s',
  async (override, expected) => {
    const provider = createMockProvider({
      config: { sessionSource: 'client', model: 'test', sessionParser: 'json.saved' },
      getSessionId: () => 'via-method',
    });
    provider.callApi
      .mockImplementationOnce(async () => ({
        output: { ...provider.config },
        sessionId: 'in-response',
      }))
      .mockResolvedValueOnce({ output: 'reply', sessionId: 'later' });
    const result = await testProviderSession({
      provider,
      sessionConfig: { sessionSource: 'server', sessionParser: override },
    });
    expect(result.details?.response1).toMatchObject({
      model: 'test',
      sessionSource: 'server',
      sessionParser: expected,
    });
    expect(provider.callApi.mock.calls.map(([, ctx]) => ctx?.vars.sessionId)).toEqual([
      undefined,
      'via-method',
    ]);
    expect(result).toMatchObject({ success: false, reason: 'forgot' });
    expect(provider.config).toMatchObject({ sessionSource: 'client', sessionParser: 'json.saved' });
    expect(result.message).toContain('different');
    expect(result.message).not.toMatch(/in-response|via-method|later/);
  },
);

it.each([
  ['{{ sessionId }}', 'Check that {{sessionId}}'],
  ['{{prompt}}', 'Include {{sessionId}}'],
])('offers client advice for %s without exposing the request', async (session, advice) => {
  const provider = createMockProvider({
    config: {
      headers: { Authorization: 'private-header' },
      body: { session, password: 'private-body' },
    },
  });
  const result = await testProviderSession({ provider });
  expect(result).toMatchObject({ success: false, reason: 'forgot' });
  expect(result.message).toContain(advice);
  expect(result.message).not.toMatch(/private-header|private-body/);
  expect(provider.callApi.mock.calls.map(([, ctx]) => ctx?.bustCache)).toEqual([true, true]);
});

it('infers a server session and uses the first returned ID starting on the second turn', async () => {
  const warn = vi.spyOn(logger, 'warn');
  const provider = createMockProvider({
    config: { body: { session: '{{sessionId}}' }, sessionParser: 'data.id' },
    response: { output: 'ok', sessionId: 'issued' },
  });
  send.mockResolvedValueOnce(grade(true));
  expect(await testProviderSession({ provider })).toMatchObject({
    success: true,
    details: { sessionSource: 'server', sessionId: 'issued', request2: { sessionId: 'issued' } },
  });
  expect(provider.callApi.mock.calls.map(([, ctx]) => ctx?.vars.sessionId)).toEqual([
    undefined,
    'issued',
  ]);
  expect(warn).not.toHaveBeenCalled();
});

it.each([
  ['client', false, '{{sessionId}} not found'],
  ['server', false, 'no session parser configured'],
  ['client', true, null],
] as const)(
  'tests %s sessions with validation bypass %s',
  async (sessionSource, skipConfigValidation, warning) => {
    send.mockResolvedValueOnce(grade(true));
    const warn = vi.spyOn(logger, 'warn');
    const provider = createMockProvider({
      config: { sessionSource },
      response: { output: 'ok', sessionId: 'issued' },
    });
    const result = await testProviderSession({ provider, options: { skipConfigValidation } });
    expect(result.success).toBe(true);
    if (warning) {
      expect(warn.mock.calls.join(' ')).toContain(warning);
    } else {
      expect(warn).not.toHaveBeenCalled();
    }
  },
);

it.each([1, 2])('stops on failed request %s and reports its error', async (turn) => {
  const provider = createMockProvider();
  if (turn === 2) {
    provider.callApi.mockResolvedValueOnce({ output: 'ok', sessionId: 'issued' });
  }
  provider.callApi.mockResolvedValueOnce({ error: 'offline' });
  const result = await testProviderSession({ provider });
  expect(result).toMatchObject({ success: false, error: 'offline' });
  if (turn === 1) {
    expect(result.details).toMatchObject({ request1: { prompt: first }, response1: 'offline' });
  } else {
    expect(result.details).toMatchObject({
      response1: 'ok',
      request2: { prompt: second, sessionId: 'issued' },
      response2: 'offline',
    });
  }
  expect(provider.callApi).toHaveBeenCalledTimes(turn);
  expect(send).not.toHaveBeenCalled();
});

it('reports an exception during a request', async () => {
  const provider = createMockProvider();
  provider.callApi.mockRejectedValueOnce(new Error('disconnected'));
  expect(await testProviderSession({ provider })).toMatchObject({
    success: false,
    error: 'disconnected',
  });
});

it('reports a grading outage and retains empty replies for inspection', async () => {
  send.mockResolvedValueOnce(Response.json({ error: 'unavailable' }, { status: 400 }));
  const provider = createMockProvider({ response: { output: '' } });
  expect(await testProviderSession({ provider })).toMatchObject({
    success: false,
    error: expect.stringContaining('unavailable'),
    details: { response1: '', response2: '' },
  });
  expect(await send.mock.calls[0][0].json()).toMatchObject({ output: '' });
});

it.each([
  [399, true, undefined],
  [400, false, 'HTTP 400'],
] as const)(
  'checks accepted HTTP status %i even without remote analysis',
  async (status, success, error) => {
    offline();
    const provider = createMockProvider({
      response: { output: 'body', metadata: { http: { status, statusText: 'fixture' } } },
    });
    expect(await testProviderConnectivity({ provider })).toMatchObject({ success, error });
    expect(send).not.toHaveBeenCalled();
  },
);

it('reports requested changes without the generic success message', async () => {
  send.mockResolvedValueOnce(Response.json({ changes_needed: true }));
  const result = await testProviderConnectivity({ provider: createMockProvider({ response }) });
  expect(result).toMatchObject({
    success: false,
    message: 'The provider configuration needs changes.',
  });
});
