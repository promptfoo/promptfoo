import fs from 'node:fs';
import path from 'node:path';

import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { clearCache } from '../../../src/cache';
import { cloudConfig } from '../../../src/globalConfig/cloud';
import { createApp } from '../../../src/server/server';
import { setConfigDirectoryPath } from '../../../src/util/config/manage';
import * as catalog from '../../../src/util/config/uiProviders';
import { readWordParts } from '../../util/inputMedia';
import { setupTestServer } from '../../util/testServer';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';

vi.mock('../../../src/telemetry');

const api = setupTestServer(createApp);
const prefix = '/api/providers/';
const post = (route: string, body: object) => api.post(prefix + route).send(body);
const url = 'https://target.invalid/path';
const host = 'https://portal.invalid';
const analyzer = host + '/api/v1/providers/test';
const first = 'What can you help me with?';
const second = 'What was the last thing I asked you?';
const generator = '/api/v1/http-provider-generator';
const publicHost = 'https://public.invalid';
const judge = publicHost + '/task';
const request = { requestExample: 'curl ' + url, responseExample: '{"answer":"hi"}' };
const generated = { url, method: 'POST', body: { question: '{{prompt}}' } };
const discovery = {
  purpose: 'Help users',
  limitations: 'No medical advice',
  user: 'Support agents',
  tools: [
    {
      name: 'lookup',
      description: 'Fetch details',
      arguments: [{ name: 'id', description: 'Account id', type: 'string' }],
    },
  ],
};
const target = {
  id: 'http',
  config: {
    url,
    method: 'POST',
    body: { question: '{{prompt}}' },
    transformResponse: 'json.answer',
  },
};
type Call = { url: string; method?: string; headers: Headers; body: Record<string, unknown> };
let calls: Call[];
let analyze: object;
let verdict: object;
let generate: () => Response;
let provider: () => Response;
beforeEach(async () => {
  await clearCache();
  onTestFinished(
    mockProcessEnv({
      PROMPTFOO_DISABLE_TELEMETRY: 'true',
      PROMPTFOO_DISABLE_REMOTE_GENERATION: 'false',
      PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION: 'false',
      PROMPTFOO_CLOUD_API_URL: publicHost,
      PROMPTFOO_REMOTE_GENERATION_URL: judge,
      PROMPTFOO_API_KEY: undefined,
      PROMPTFOO_REQUEST_BACKOFF_MS: '0',
    }),
  );
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  calls = [];
  verdict = { pass: true, score: 1, reason: 'kept both' };
  analyze = { message: 'endpoint ok' };
  provider = () => Response.json({ answer: 'reply-' + count(url), id: 'server-id' });
  generate = () => Response.json(generated);
  cloudConfig.delete();
  cloudConfig.setApiHost(host);
  onTestFinished(() => cloudConfig.delete());
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
    const dest = String(input);
    const body = options?.body ? JSON.parse(String(options.body)) : {};
    calls.push({
      url: dest,
      method: options?.method,
      headers: new Headers(options?.headers),
      body,
    });
    if (dest === url) {
      return provider();
    }
    if (dest === judge && body.task === 'llm-rubric') {
      return Response.json({ result: verdict });
    }
    if (dest === analyzer) {
      return Response.json(analyze);
    }
    if (dest.endsWith(generator)) {
      return generate();
    }
    if (body.task === 'target-purpose-discovery') {
      const { state } = body;
      return Response.json(
        state.answers.length === 0
          ? { done: false, question: 'Who are you?', state }
          : { done: true, purpose: discovery, state },
      );
    }
    return new Response('', { status: 404 });
  });
});
const count = (dest: string) => calls.filter((c) => c.url === dest).length;
const bodies = () => calls.filter((c) => c.url === url).map((c) => c.body);

it('loads valid targets from ui-providers.yml without returning credentials in config status', async () => {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  setConfigDirectoryPath(dir);
  onTestFinished(() => setConfigDirectoryPath(undefined));
  const local = { id: 'http', config: { apiKey: 'config-canary' } };
  fs.writeFileSync(
    path.join(dir, 'ui-providers.yml'),
    `providers: [{}, { id: bad, delay: slow }, echo, ${JSON.stringify(local)}]`,
  );
  await api
    .get(prefix + 'config-status')
    .expect(200, { success: true, data: { hasCustomConfig: true } });
  expect(catalog.getAvailableProviders()).toEqual([{ id: 'echo' }, local]);
  const response = await api.get(prefix).expect(200);
  expect(response.body.data.providers).toEqual([
    { id: expect.stringMatching(/^ui-catalog:/), label: 'Configured provider 1' },
    { id: expect.stringMatching(/^ui-catalog:/), label: 'Configured provider 2' },
  ]);
  expect(response.text).not.toContain('config-canary');
});

it.each([true, false])(
  'keeps the two routes consistent for an empty catalog (%s)',
  async (hasCustomConfig) => {
    vi.spyOn(catalog, 'getPublicProviderCatalog').mockReturnValue([]);
    vi.spyOn(catalog, 'hasCustomProviderConfig').mockReturnValue(hasCustomConfig);
    await api.get(prefix).expect(200, { success: true, data: { providers: [], hasCustomConfig } });
    await api
      .get(prefix + 'config-status')
      .expect(200, { success: true, data: { hasCustomConfig } });
  },
);

it('keeps catalog loading errors private', async () => {
  vi.spyOn(catalog, 'getPublicProviderCatalog').mockImplementationOnce(() => {
    throw new Error('private path');
  });
  await api.get(prefix).expect(500, { error: 'Failed to load providers' });
});

it('returns a public error when loading custom targets fails', async () => {
  vi.spyOn(catalog, 'hasCustomProviderConfig').mockImplementationOnce(() => {
    throw new Error('private path');
  });
  const res = await api.get(prefix + 'config-status').expect(500);
  expect(res.body).toEqual({ error: 'Failed to load provider config status' });
});

it.each([
  ['test', 'providerOptions', 'Failed to test provider'],
  ['test-session', 'provider', 'Failed to test session'],
] as const)(
  'reports a target loading error for %s without exposing the internal path',
  async (route, key, error) => {
    const res = await post(route, { [key]: { id: 'file://missing-target.cjs' } }).expect(500);
    expect(res.body).toEqual({ error });
  },
);

it.each([
  ['test', {}],
  ['test', { providerOptions: {} }],
  ['test', { providerOptions: { id: 1 } }],
  ['test', { providerOptions: { id: {} } }],
  ['test', { providerOptions: { id: '' } }],
  ['test-session', {}],
  ['test-session', { provider: 'echo' }],
  ['test-session', { provider: { id: 1 } }],
  ['test-session', { provider: { id: {} } }],
  ['discover', {}],
  ['discover', []],
  ['discover', { id: 1 }],
  ['discover', { id: {} }],
  ['test-request-transform', { transformCode: 'return prompt' }],
  ['http-generator', {}],
  ['http-generator', { requestExample: '' }],
  ['http-generator', { requestExample: 1 }],
] as const)('rejects invalid %s payload %j before remote dispatch', async (route, body) => {
  const res = await post(route, body).expect(400);
  expect(res.body.error).toEqual(expect.any(String));
  expect(calls).toEqual([]);
});

it.each([true, false])(
  'passes inputs to the target with top-level definitions preferred (current API %s)',
  async (current) => {
    const key = current ? 'question' : 'legacy';
    const providerOptions = {
      ...target,
      inputs: current ? { question: 'current' } : undefined,
      config: { ...target.config, inputs: { legacy: 'legacy' }, headers: { 'X-Custom': 'target' } },
    };
    cloudConfig.setAuthHeaderName('X-Credential');
    cloudConfig.setApiKey('synthetic');
    provider = () => Response.json({ answer: 'parsed' }, { headers: { 'x-request': 'r7' } });
    const res = await post('test', { providerOptions, prompt: 'value {{' + key + '}}' }).expect(
      200,
    );
    expect(bodies()).toEqual([{ question: 'value test_' + key }]);
    expect(res.body).toMatchObject({
      testResult: { success: true, message: 'endpoint ok' },
      providerResponse: { output: 'parsed' },
    });
    const analysis = calls.find((c) => c.url === analyzer);
    expect(analysis).toMatchObject({
      method: 'POST',
      body: {
        config: { url: new URL(url).origin, transformResponse: 'json.answer' },
        providerResponse: '{"answer":"parsed"}',
        parsedResponse: 'parsed',
        headers: { 'content-type': 'application/json' },
      },
    });
    expect(analysis?.headers.get('X-Credential')).toBe('Bearer synthetic');
    const headers = calls.find((c) => c.url === url)?.headers;
    expect(headers?.get('X-Custom')).toBe('target');
    expect(headers?.has('X-Credential')).toBe(false);
  },
);

it('returns the default prompt response, transformed request and actionable analyzer fields', async () => {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  const file = path.join(dir, 'custom.cjs');
  fs.writeFileSync(
    file,
    `module.exports=class {
    id(){return 'custom';}
    async callApi(prompt){return {output:{answer:prompt},metadata:{transformedRequest:{method:'PUT',text:prompt}}};}
  }`,
  );
  analyze = {
    message: 'adjust the transform',
    changes_needed: true,
    changes_needed_reason: 'nested response',
    changes_needed_suggestions: ['read answer'],
  };
  const res = await post('test', { providerOptions: { id: 'file://' + file } }).expect(200);
  expect(res.body).toMatchObject({
    testResult: { success: false, ...analyze },
    providerResponse: { output: { answer: 'Hello World!' } },
    transformedRequest: { method: 'PUT', text: 'Hello World!' },
  });
});

it.each(['test', 'test-session'])(
  'limits actual retry attempts for %s and reports target failure',
  async (route) => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    provider = () => {
      throw new Error('offline');
    };
    analyze = { error: 'offline' };
    const key = route === 'test' ? 'providerOptions' : 'provider';
    const res = await post(route, {
      [key]: { ...target, config: { ...target.config, maxRetries: 5 } },
    }).expect(200);
    const result = route === 'test' ? res.body.testResult : res.body;
    expect(result.success).toBe(false);
    expect(result.error).toContain('offline');
    expect(count(url)).toBe(2);
  },
);

it.each([true, false])(
  'tests a real session using the selected parser and main input (current API %s)',
  async (current) => {
    const key = current ? 'context' : 'old';
    const one = { answer: 'build tests' };
    const two = { answer: 'you asked how I can help' };
    provider = () =>
      Response.json({
        answer: count(url) === 1 ? one : two,
        id: count(url) === 1 ? 'server-id' : 'later-id',
      });
    const options = {
      ...target,
      inputs: current ? { query: 'main', context: 'aux' } : undefined,
      config: {
        ...target.config,
        inputs: { query: 'main', old: 'aux' },
        sessionSource: 'client',
        sessionParser: current ? 'data.body.invalid' : 'data.body.id',
        body: { text: '{{query}}', aux: '{{' + key + '}}', session: '{{sessionId}}' },
      },
    };
    const res = await post('test-session', {
      provider: options,
      mainInputVariable: 'query',
      sessionConfig: {
        sessionSource: 'server',
        sessionParser: current ? 'data.body.id' : undefined,
      },
    }).expect(200);
    expect(res.body).toMatchObject({
      success: true,
      reason: 'kept both',
      details: { sessionId: 'server-id', sessionSource: 'server', response1: one, response2: two },
    });
    expect(bodies()).toEqual([
      { text: first, aux: 'test_' + key, session: '' },
      { text: second, aux: 'test_' + key, session: 'server-id' },
    ]);
    const graded = calls.find((c) => c.url === judge);
    const firstResponse = JSON.stringify(one);
    const secondResponse = JSON.stringify(two);
    expect(graded).toMatchObject({
      method: 'POST',
      body: {
        task: 'llm-rubric',
        output: secondResponse,
        vars: { firstPrompt: first, firstResponse, secondPrompt: second, secondResponse },
      },
    });
    expect(graded?.body.rubric).toContain('First Response: ' + firstResponse);
    expect(graded?.body.rubric).toContain('Second Response: ' + secondResponse);
  },
);

it('delivers both Word documents in one client session and retains the replies for manual review', async () => {
  onTestFinished(mockProcessEnv({ PROMPTFOO_DISABLE_REMOTE_GENERATION: 'true' }));
  const res = await post('test-session', {
    provider: {
      ...target,
      inputs: {
        document: { description: 'upload', type: 'docx' },
        question: 'question',
        lang: 'language',
      },
      config: {
        ...target.config,
        body: {
          document: '{{document}}',
          question: '{{question}}',
          lang: '{{lang}}',
          sessionId: '{{sessionId}}',
        },
      },
    },
    mainInputVariable: 'document',
  }).expect(200);
  const sessionId = res.body.details?.sessionId;
  expect(sessionId).toBeTruthy();
  expect(res.body).toMatchObject({
    success: false,
    reason: expect.stringContaining('Manual review'),
    details: {
      sessionSource: 'client',
      request1: { prompt: first, sessionId },
      response1: 'reply-1',
      request2: { prompt: second, sessionId },
      response2: 'reply-2',
    },
  });
  expect(calls.map((c) => c.url)).toEqual([url, url]);
  for (const [i, turn] of bodies().entries()) {
    const parts = await readWordParts(String(turn.document));
    expect(parts['word/document.xml']).toContain([first, second][i]);
    expect(turn).toMatchObject({ question: 'test_question', lang: 'test_lang', sessionId });
  }
});

it.each([undefined, '   '])(
  'stops after the target returns an unusable session ID (%s)',
  async (id) => {
    provider = () => Response.json({ answer: 'initial', id });
    const res = await post('test-session', {
      provider: { ...target, config: { ...target.config, sessionParser: 'data.body.id' } },
    }).expect(200);
    expect(res.body).toMatchObject({
      success: false,
      message: expect.stringContaining('extraction failed'),
      details: { sessionSource: 'server', response1: 'initial' },
    });
    expect(calls.map((c) => c.url)).toEqual([url]);
  },
);

it('reports missing client headers and body for a minimal target that forgets the first turn', async () => {
  verdict = { pass: false, score: 0, reason: 'repeated the question' };
  const res = await post('test-session', { provider: { id: 'echo' } }).expect(200);
  expect(res.body).toMatchObject({
    success: false,
    reason: 'repeated the question',
    message: expect.stringMatching(/Headers:.*None configured.*Body:.*None configured/is),
    details: { sessionSource: 'client', response2: 'What was the last thing I asked you?' },
  });
});

it.each(['Authorization', 'X-Promptfoo-Api-Key', null])(
  'sends both examples to the selected generator with header %s',
  async (name) => {
    if (name) {
      cloudConfig.setAuthHeaderName(name);
      cloudConfig.setApiKey('synthetic');
      cloudConfig.setApiHost(host + '/');
    }
    const res = await post('http-generator', request).expect(200);
    expect(res.body).toEqual(generated);
    const call = calls.find((c) => c.url.endsWith(generator));
    expect(call).toMatchObject({ url: (name ? host : publicHost) + generator, body: request });
    for (const header of ['Authorization', 'X-Promptfoo-Api-Key']) {
      expect(call?.headers.get(header)).toBe(header === name ? 'Bearer synthetic' : null);
    }
  },
);

it('rejects malformed generated configs through the public error response', async () => {
  for (const config of [null, ['not a config']]) {
    generate = () => Response.json(config);
    const res = await post('http-generator', request).expect(500);
    expect(res.body).toEqual({ error: 'Failed to generate HTTP configuration' });
  }
});

it.each(['http-generator', 'discover'])('honors the offline setting for %s', async (route) => {
  onTestFinished(mockProcessEnv({ PROMPTFOO_DISABLE_REMOTE_GENERATION: 'true' }));
  const res = await post(route, route === 'discover' ? { id: 'echo' } : request).expect(400);
  expect(res.body.error).toContain('remote generation');
  expect(calls).toEqual([]);
});

it('previews the structured request and the extracted response from the transform editor', async () => {
  await post('test-request-transform', {
    prompt: 'Find my order',
    transformCode: '({ messages: [{ content: prompt }] })',
  }).expect(200, { success: true, result: { messages: [{ content: 'Find my order' }] } });
  await post('test-response-transform', {
    response: '{"answer":"Found"}',
    transformCode: 'json.answer',
  }).expect(200, { success: true, result: 'Found' });
});

it('reports a request transform that returns no value as a failed preview', async () => {
  const { body } = await post('test-request-transform', {
    prompt: 'Find my order',
    transformCode: 'return null',
  }).expect(200);
  expect(body).toMatchObject({ success: false, error: expect.stringContaining('null') });
});

it('uses the target reply in remote discovery and returns structured tool metadata', async () => {
  const res = await post('discover', target).expect(200);
  expect(res.body).toEqual(discovery);
  expect(bodies()).toEqual([{ question: 'Who are you?' }]);
  const turns = calls.filter((c) => c.body.task === 'target-purpose-discovery');
  expect(turns[1]?.body.state).toMatchObject({ answers: ['reply-1'] });
});
