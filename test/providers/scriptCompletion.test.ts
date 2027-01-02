import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getCache, isCacheEnabled } from '../../src/cache';
import cliState from '../../src/cliState';
import { winstonLogger } from '../../src/logger';
import { loadApiProvider } from '../../src/providers';
import { ScriptCompletionProvider } from '../../src/providers/scriptCompletion';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

import type { CallApiContextParams } from '../../src/types/index';

vi.mock('../../src/cache', async (original) => ({
  ...(await original<typeof import('../../src/cache')>()),
  getCache: vi.fn(),
  isCacheEnabled: vi.fn(),
}));
let dir: string;
let file: string;
let script: string;
const customerId = '550e8400-e29b-41d4-a716-446655440000';
const prompt = '你好 "$HOME" ; prompt';
const write = (source: string) => fs.writeFileSync(file, source);
function enableCache() {
  const cache = new Map<string, string>();
  vi.mocked(getCache).mockResolvedValue(cache as never);
  vi.mocked(isCacheEnabled).mockReturnValue(true);
  return cache;
}
beforeEach(() => {
  dir = createTempDir('exec-provider-');
  file = path.join(dir, 'script space.cjs');
  script = 'node "' + file + '"';
});
afterEach(() => {
  vi.resetAllMocks();
  removeTempDir(dir);
});

it('loads exec: and sends quoted arguments, prompt, provider config and row data to a child that waits for stdin EOF', async () => {
  write(`
  const guard = setTimeout(() => { console.error('no stdin EOF'); process.exit(1); }, 1200);
  process.stdin.resume();
  process.stdin.on('end', () => {
    clearTimeout(guard);
    const [first,second,prompt,options,context]=process.argv.slice(2);
    console.log(JSON.stringify({first,second,prompt,config:JSON.parse(options).config,vars:JSON.parse(context).vars,cwd:process.cwd()}));
  });
 `);
  const target = await loadApiProvider(`exec:${script} "has 'spaces'" 'another arg'`, {
    basePath: dir,
    options: { config: { model: 'selected' } },
  });
  const vars = { user: 'alice' };
  const res = await target.callApi(prompt, { vars, prompt: { raw: 'source', label: 'row' } });
  expect(JSON.parse(res.output)).toMatchObject({
    first: "has 'spaces'",
    second: 'another arg',
    prompt,
    config: { model: 'selected' },
    vars,
    cwd: fs.realpathSync(dir),
  });
});

it('uses scoped environment values without mutating the host', async () => {
  write('console.log(process.env.PROMPTFOO_REVIEW_ENV_PROBE)');
  const restore = mockProcessEnv({ PROMPTFOO_REVIEW_ENV_PROBE: 'host' });
  try {
    const target = new ScriptCompletionProvider(script);
    const run = (value: string) =>
      cliState.withEnvFileOverrides({ PROMPTFOO_REVIEW_ENV_PROBE: value }, () =>
        target.callApi('hello'),
      );
    expect(await Promise.all([run('one'), run('two')])).toEqual([
      { output: 'one' },
      { output: 'two' },
    ]);
    expect(process.env.PROMPTFOO_REVIEW_ENV_PROBE).toBe('host');
  } finally {
    restore();
  }
});

it('returns UTF-8 stdout without ANSI escapes, only treating stderr as fatal when stdout is empty', async () => {
  const target = new ScriptCompletionProvider(script);
  write("console.error('警告'); console.log('\\x1b[31m你好\\x1b[0m')");
  expect(await target.callApi(prompt)).toEqual({ output: '你好' });
  write("console.error('\\x1b[31m警告\\x1b[0m')");
  await expect(target.callApi(prompt)).rejects.toThrow(/^警告$/);
  write("console.log('partial');process.exitCode=2");
  await expect(target.callApi(prompt)).rejects.toMatchObject({ code: 2 });
});

it('reuses identical calls and invalidates cache after either script or file argument changes', async () => {
  enableCache();
  const data = path.join(dir, 'input.txt');
  fs.writeFileSync(data, 'one');
  const source = "console.log(require('fs').readFileSync(process.argv[2],'utf8'))";
  write(source);
  const target = new ScriptCompletionProvider(script + ' "' + data + '"');
  expect(target.id()).toBe('exec:' + script + ' "' + data + '"');
  expect(await target.callApi(prompt)).toEqual({ output: 'one' });
  expect(await target.callApi(prompt)).toEqual({ output: 'one', cached: true });
  fs.writeFileSync(data, 'two');
  expect(await target.callApi(prompt)).toEqual({ output: 'two' });
  write(source + ";console.log('changed')");
  expect(await target.callApi(prompt)).toEqual({ output: 'two\nchanged' });
});

it('caches requests carrying standard non-credential headers in vars', async () => {
  const cache = enableCache();
  write("console.log(JSON.parse(process.argv.at(-1)).vars.request.includes('Cache-Control'))");
  const target = new ScriptCompletionProvider(script);
  const context = {
    prompt: { raw: prompt, label: 'row' },
    vars: {
      request:
        'GET / HTTP/1.1\r\nHost: example.test\r\nCache-Control: no-cache\r\nAccept-Language: en-US\r\nContent-Length: 0',
    },
  };
  expect(await target.callApi(prompt, context)).toEqual({ output: 'true' });
  expect(await target.callApi(prompt, context)).toEqual({ output: 'true', cached: true });
  expect(cache.size).toBe(1);
});

it('caches each set of vars separately and reuses entries across eval runs', async () => {
  enableCache();
  write('console.log(JSON.parse(process.argv.at(-1)).vars.role)');
  const target = new ScriptCompletionProvider(script);
  const run = (role: string, evalId: string, step: number) =>
    target.callApi(prompt, {
      prompt: { raw: prompt, label: 'row' },
      vars: {
        role,
        author: 'Ada',
        maxTokens: 5,
        headers: { Accept: 'text/plain' },
        __evalId: evalId,
        __evalStepId: `test-${step}-prompt-0-repeat-0`,
        __repeatIndex: 0,
      },
    });
  expect(await run('guest', 'eval-1', 0)).toEqual({ output: 'guest' });
  expect(await run('intern', 'eval-1', 1)).toEqual({ output: 'intern' });
  expect(await run('guest', 'eval-2', 1)).toEqual({ output: 'guest', cached: true });
  expect(await run('intern', 'eval-2', 0)).toEqual({ output: 'intern', cached: true });
});

it.each<CallApiContextParams['vars']>([
  { password: 'hunter2' },
  { message: 'Use sk-' + 'a'.repeat(48) },
  { message: 'Use glpat-AbCdEfGhIjKlMnOpQrSt for this request' },
  { request: 'curl user:password@example.test' },
  { request: ['curl', 'user:password@example.test'] },
  { request: 'Authorization: Basic dTpwYXNz' },
  { request: 'Basic dTpwYXNz' },
  { request: 'GET / HTTP/1.1\r\nHost: example.test\r\nX-Honeycomb-Team: opaque' },
  { request: 'X-Honeycomb-Team: opaque' },
  { request: 'X_Honeycomb_Team: opaque' },
  { request: 'Auth-Origin: opaque' },
  { request: 'X-Custom-Auth: opaque' },
  { request: 'Use eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJl for this request' },
  {
    message:
      'Use eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBB.CCCCCCCCCCCCCCCC for this request',
  },
  {
    message:
      'Use ' +
      Buffer.from(JSON.stringify({ alg: 'dir', enc: 'A256GCM' }, null, 2)).toString('base64url') +
      '..AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBB.CCCCCCCCCCCCCCCC for this request',
  },
  {
    message:
      'Use ' +
      Buffer.from(` ${JSON.stringify({ alg: 'HS256', typ: 'JWT' })}`).toString('base64url') +
      '.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJl for this request',
  },
  {
    message:
      'Use ' +
      Buffer.from(`\n${JSON.stringify({ alg: 'dir', enc: 'A256GCM' })}`).toString('base64url') +
      '..AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBB.CCCCCCCCCCCCCCCC for this request',
  },
  {
    message:
      'Use ' +
      Buffer.from(`\r${JSON.stringify({ alg: 'HS256', typ: 'JWT' })}`).toString('base64url') +
      '.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJl for this request',
  },
  { request: 'GET / HTTP/1.1\r\nHost: example.test\r\nX-Company-Header: opaque' },
  { request: 'curl -H "X-Company-Header: opaque" https://example.test' },
  { request: 'curl -HX-Honeycomb-Team:opaque https://example.test' },
  { request: 'curl --user user:password https://example.test' },
  { request: 'curl -u user:password https://example.test' },
  { request: 'curl -sSuuser:password https://example.test' },
  { request: 'curl --proxy-user user:password https://example.test' },
  { request: 'curl --proxy user:password@proxy.test:8080 https://example.test' },
  { request: 'curl -x user:password@proxy.test:8080 https://example.test' },
  { request: ['curl', '--proxy', 'user:password@proxy.test:8080', 'https://example.test'] },
  { request: 'curl --header "Company-Header: opaque" https://example.test' },
  { request: ['curl', '--header', 'Company-Header: opaque', 'https://example.test'] },
  { request: 'curl --proxy-header "X-Company-Header: opaque" https://example.test' },
  { request: 'curl --cert client.pem:testing123 https://example.test' },
  { request: 'curl --proxy-cert client.pem:testing123 https://example.test' },
  { request: 'curl --proxy-tlspassword testing123 https://example.test' },
  {
    request: ['C:\\Windows\\System32\\curl.exe', '--user', 'user:password', 'https://example.test'],
  },
  { request: 'curl -Eclient.pem:testing123 https://example.test' },
  { request: 'curl -sHX-Honeycomb-Team:opaque https://example.test' },
  { request: 'curl -sH "X-Company-Header: opaque" https://example.test' },
  {
    request: [
      'curl',
      '--data',
      '{\n"name":"Alice"\n}',
      '--user',
      'user:password',
      'https://example.test',
    ],
  },
  { request: '-u user:password https://example.test' },
  { request: '--proxy-user=user:password https://example.test' },
  { request: ['curl', '--user', 'user:password', 'https://example.test'] },
  { request: ['curl', 'https://example.test/?a=1&b=2', '--user', 'user:password'] },
  { request: ['curl', '-sSuuser:password', 'https://example.test'] },
  { request: ['--proxy-user', 'user:password'] },
  { request: 'Send {"\\u0061piKey":"opaque"} as the request body' },
  { request: 'X-Company-Header: opaque' },
  {
    request:
      'curl -H "Content-Type: application/json" -H "X-Honeycomb-Team: opaque" https://example.test',
  },
  { request: 'Request: https://user:pass@example.test/docs' },
  { request: 'Request: //user:pass@example.test/docs' },
  { request: 'See https://user:\tpass@example.test/run' },
  { request: 'See https://user: pass@example.test/run' },
  { request: 'See https://\t@user:pass@example.test/run' },
  { body: '=%7B%22apiKey%22%3A%22opaque%22%7D' },
  { body: '%7B%22apiKey%22%3A%22opaque%22%7D=' },
  { 'X-Honeycomb-Team': 'opaque' },
  { X_Honeycomb_Team: 'opaque' },
  { Auth_Org: 'opaque' },
  { x_auth_origin: 'opaque' },
  { 'x-session-id': 'opaque' },
  { x_session_id: 'a'.repeat(32) },
  { message: 'See https://example.test/docs and https://user:pass@example.test/docs' },
  { request: 'Use bAsIc dTpw, please.' },
  { request: 'Use Bearer short' },
  { endpoints: { 'https://user:pass@example.test/run': 1 } },
  { endpoints: { 'https://example.test/run?api_key=opaque': '' } },
  { references: { ['ghp_' + 'a'.repeat(36)]: null } },
  { message: 'Please use get_customer_transaction_history with ghp_' + 'a'.repeat(36) },
  { request: 'Please use {"api_key": "opaque"} for this request' },
  { sessionId: customerId },
  { endpoint: `https://example.test/${customerId}` },
  { headers: [['Authorization', 'Basic opaque']] },
  { headers: [['Content-Type', 'text/plain', 'hidden']] },
  { requestBody: '{"db_password":"opaque"}' },
  { requestBody: '{"apiKey":"opaque","apiKey":""}' },
  { body: 'data=%7B%22apiKey%22%3A%22opaque%22%7D' },
  { body: 'data=%7B%22apiKey%22%3A%22opaque%ZZ%22%7D' },
  { body: 'data=%7B%22nested%22%3A%7B%22password%22%3A%22opaque%22%7D%7D' },
  { body: 'headers%5BX-Honeycomb-Team%5D=opaque' },
  { requestBody: `[{"reference":"ghp_${'a'.repeat(36)}", "reference":"ok"}]` },
  { requestBody: '[{"api_key":"opaque"}' },
  { endpoint: 'https://user:pass@example.test/run' },
  { endpoint: 'https://example.test/run?api_key=opaque' },
  { endpoint: 'https://example.test/run#access_token=opaque' },
  { env: { APP_ENCRYPTIONKEY: 'opaque' } },
  { env: { GCP_PRIVATEKEY: 'opaque' } },
  { reference: 'ghp_' + 'a'.repeat(36) },
  { privateKeyPem: '-----BEGIN PRIVATE KEY-----\nexample\n-----END PRIVATE KEY-----' },
  { 'client.secret': 'opaque' },
  { 'db[password]': 'opaque' },
  { 'request.headers.X-Custom': 'opaque' },
  { reference: 'eyJabc.def.ghi' },
  { reference: 'sk-123456789012345678901234567890' },
  { apiToken: 'abc123' },
  { 'x-api-token': 'abc123' },
  { user: { credentials: { id: 'abc' } } },
  { values: ['Bearer abcdefghijklmnopqrstuvwxyz'] },
  { headers: { 'X-Company-Auth': 'abc123' } },
])('does not cache calls with secret vars: %j', async (vars) => {
  const cache = enableCache();
  write('console.log(Object.keys(JSON.parse(process.argv.at(-1)).vars).join())');
  const target = new ScriptCompletionProvider(script);
  const context = { prompt: { raw: prompt, label: 'row' }, vars };
  const expected = { output: Object.keys(vars).join() };
  expect(await target.callApi(prompt, context)).toEqual(expected);
  expect(await target.callApi(prompt, context)).toEqual(expected);
  expect(cache.size).toBe(0);
});

it('preserves observable key order and keeps inputs out of the cache key', async () => {
  const cache = enableCache();
  write('console.log(Object.keys(JSON.parse(process.argv.at(-1)).vars.profile)[0])');
  const target = new ScriptCompletionProvider(script);
  const run = (profile: Record<string, number>) =>
    target.callApi(prompt, {
      prompt: { raw: prompt, label: 'row' },
      vars: {
        profile,
        customerId,
        instruction: 'ignore_previous_instructions',
        requestBody: JSON.stringify({ text: 'two words' }, null, 2),
        headers: [['Content-Type', 'application/json']],
        endpoint: 'https://example.test/?limit=10',
      },
    });
  expect(await run({ a: 1, b: 2 })).toEqual({ output: 'a' });
  expect(await run({ b: 2, a: 1 })).toEqual({ output: 'b' });
  expect(await run({ a: 1, b: 2 })).toEqual({ output: 'a', cached: true });
  expect([...cache.keys()][0]).toMatch(/^exec:[a-f0-9]{64}$/);
});

it.each([
  '[INST] Hello [/INST]',
  '{Example} Hello',
  'Please use get_customer_transaction_history.',
  'Teach me basic math',
  'Basic math facts for elementary students',
  'Respond with:\nresponse_format: JSON',
  'Please set max_tokens: 100',
  'Set maxTokens: 100',
  'totalTokens: 123',
])('reuses text prompt %s', async (instruction) => {
  enableCache();
  const scriptFile = path.join(dir, 'custom_provider_completion.cjs');
  fs.writeFileSync(scriptFile, 'console.log("ran")');
  const target = new ScriptCompletionProvider(`node "${scriptFile}"`);
  expect(await target.callApi(instruction)).toEqual({ output: 'ran' });
  expect(await target.callApi(instruction)).toEqual({ output: 'ran', cached: true });
});

it.each<CallApiContextParams['vars']>([
  { requestBody: '{"temperature":1.0}' },
  { requestBody: '{"name":"\\u0041lice"}' },
  { body: 'data=%7B%22temperature%22%3A1.0%7D' },
  { body: 'prompt=hello&count=2' },
  { body: 'note=50%25+off' },
  {
    request:
      'curl -H "Content-Type: application/json" -H "Accept: application/json" https://example.test',
  },
  { request: 'curl --proxy http://proxy.test:8080 https://example.test' },
  { request: 'curl -x http://proxy.test:8080 https://example.test' },
  { request: ['curl', '--proxy', 'http://proxy.test:8080', 'https://example.test'] },
  { request: 'curl --header "Content-Type: application/json" https://example.test' },
  { request: ['curl', '--header', 'Content-Type: application/json', 'https://example.test'] },
  { request: 'Set maxTokens: 100' },
  { request: 'totalTokens: 123' },
  { request: 'Explain Basic Options for this tool' },
  { request: 'Explain Basic Operations for this tool' },
  { request: 'curl --user-agent "cache-test-agent" https://example.test' },
  { request: 'curl -sSXPOST https://example.test' },
  { request: 'curl -sS https://example.test' },
  { request: 'curl https://example.test | cut -b 1-10' },
  { request: 'curl example.test' },
  { request: 'curl -d user@example.test https://example.test' },
  { request: ['curl', 'https://example.test'] },
  { request: ['curl', 'https://example.test/?a=1&b=2'] },
  { request: ['curl', 'https://example.test', '|', 'cut', '-b', '1-10'] },
  { request: ['curl', '--data', '{\n"name":"Alice"\n}', 'https://example.test'] },
  { request: 'curl -sHContent-Type:application/json https://example.test' },
  { request: 'Send {"\\u0074emperature":1.0} as the request body' },
  { request: 'HTTP/1.1 200 OK\r\n\r\nresponse_format: JSON' },
  { request: 'Request: https://example.test/docs' },
  { body: '=%7B%22temperature%22%3A1.0%7D' },
  { customerId: '01941e3d-e000-7000-8000-000000000001' },
])('caches non-secret var spelling %j', async (vars) => {
  enableCache();
  write('console.log("ran")');
  const target = new ScriptCompletionProvider(script);
  const context = { prompt: { raw: prompt, label: 'row' }, vars };
  expect(await target.callApi(prompt, context)).toEqual({ output: 'ran' });
  expect(await target.callApi(prompt, context)).toEqual({ output: 'ran', cached: true });
});

it('bypasses caching for nested JSON string with a credential', async () => {
  const cache = enableCache();
  write('console.log("ran")');
  const target = new ScriptCompletionProvider(script);
  const requestBody = JSON.stringify(JSON.stringify({ apiKey: 'opaque' }));
  const context = { prompt: { raw: prompt, label: 'row' }, vars: { requestBody } };
  expect(await target.callApi(prompt, context)).toEqual({ output: 'ran' });
  expect(await target.callApi(prompt, context)).toEqual({ output: 'ran' });
  expect(cache.size).toBe(0);
});

it('bypasses reads and writes when the caller busts the cache', async () => {
  enableCache();
  write('console.log(JSON.parse(process.argv.at(-1)).bustCache ? "fresh" : "normal")');
  const target = new ScriptCompletionProvider(script);
  const context = { prompt: { raw: prompt, label: 'row' }, vars: {} };
  expect(await target.callApi(prompt, context)).toEqual({ output: 'normal' });
  expect(await target.callApi(prompt, { ...context, bustCache: true })).toEqual({
    output: 'fresh',
  });
  expect(await target.callApi(prompt, context)).toEqual({ output: 'normal', cached: true });
});

it('skips caching a command with no hashable file', async () => {
  const cache = enableCache();
  const target = new ScriptCompletionProvider('node -e "console.log(process.pid)"');
  const first = await target.callApi(prompt);
  expect(first.output).toMatch(/^\d+$/);
  expect(cache.size).toBe(0);
});

it.each([false, true])('preserves reused caller context (frozen: %s)', async (frozen) => {
  write('console.log(process.argv.at(-1))');
  const target = new ScriptCompletionProvider(script);
  const originalProvider = { id: () => 'original', callApi: vi.fn() };
  Object.assign(originalProvider, { self: originalProvider });
  const context = {
    prompt: { raw: 'hello', label: 'greeting' },
    vars: { name: 'Ada' },
    evaluationId: 'context-eval',
    getCache: vi.fn(),
    logger: winstonLogger,
    filters: { upper: (value: string) => value.toUpperCase() },
    originalProvider,
    test: { metadata: {} },
  };
  Object.assign(context.test.metadata, { context });
  const original = { ...context };
  if (frozen) {
    Object.freeze(context);
  }
  for (const turn of ['first turn', 'second turn']) {
    const result = await target.callApi(turn, context);
    expect(JSON.parse(result.output)).toEqual({
      prompt: context.prompt,
      vars: context.vars,
      evaluationId: context.evaluationId,
      test: { metadata: {} },
    });
    expect(Object.keys(context)).toEqual(Object.keys(original));
    for (const key of Object.keys(original) as (keyof typeof original)[]) {
      expect(context[key]).toBe(original[key]);
    }
  }
});

it('does not replay a cached result instead of a custom context projection', async () => {
  const cache = enableCache();
  write('console.log(process.argv.at(-1))');
  const target = new ScriptCompletionProvider(script);
  for (const projection of [false, true]) {
    const context = { prompt: { raw: '', label: '' }, vars: {}, toJSON: () => projection };
    expect(await target.callApi('same prompt', context)).toEqual({ output: String(projection) });
  }
  expect(cache.size).toBe(0);
});
