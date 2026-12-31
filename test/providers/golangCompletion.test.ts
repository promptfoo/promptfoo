import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { ExecFileOptions } from 'child_process';

import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCache, withCacheEnabled, withCacheNamespace } from '../../src/cache';
import cliState from '../../src/cliState';
import logger from '../../src/logger';
import { GolangProvider } from '../../src/providers/golangCompletion';
import * as files from '../../src/util/file';
import { isSecretEnvVarName } from '../../src/util/sanitizer';
import { createTempDir, removeTempDir } from '../util/utils';

import type { CallApiContextParams } from '../../src/types/providers';

type Execute = (
  file: string,
  args: string[],
  options: ExecFileOptions,
) => Promise<{ stdout: string; stderr?: string }>;

const execute = vi.hoisted(() => vi.fn<Execute>());

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: execute }),
}));
const real = await vi.importActual<typeof import('node:child_process')>('node:child_process');
const runChild = promisify(real.execFile);
const packageInfo = { stdout: '{"Name":"main"}' };

describe('GolangProvider', () => {
  let root: string;
  let directory: string;
  let provider: GolangProvider;
  let stdout: string;

  aroundEach((run) => withCacheNamespace(randomUUID(), () => withCacheEnabled(true, run)));
  beforeEach(async () => {
    // Cache tests require a credential-free subprocess. Vitest supplies mock keys by default.
    for (const name of Object.keys(process.env).filter(isSecretEnvVarName)) {
      vi.stubEnv(name, undefined);
    }
    vi.stubEnv('GOENV', 'off');
    for (const name of [
      // CI exports its Node matrix as JSON, which deliberately bypasses caching.
      'NODE_FLOORS',
      'GOFLAGS',
      'GOEXPERIMENT',
      'GOOS',
      'GOARCH',
      'GOROOT',
      'GOTOOLCHAIN',
      'GOWORK',
      'GOFIPS140',
      'GO111MODULE',
      'GOAMD64',
      'CGO_ENABLED',
    ]) {
      vi.stubEnv(name, undefined);
    }
    root = createTempDir();
    directory = path.join(root, 'module');
    vi.spyOn(os, 'tmpdir').mockReturnValue(root);
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, 'go.mod'), 'module example.com/provider');
    await fs.writeFile(path.join(directory, 'main.go'), 'package main');
    provider = new GolangProvider(path.join(directory, 'main.go'), { config: {} });
    stdout = '{"output":"answer"}';
    execute
      .mockReset()
      .mockImplementation(async (_file, args) => (args[0] === 'list' ? packageInfo : { stdout }));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    removeTempDir(root);
  });

  it.each([
    ['win32', 'golang_wrapper.exe'],
    ['linux', 'golang_wrapper'],
    ['darwin', 'golang_wrapper'],
  ] as const)('executes the built binary for %s', async (platform, filename) => {
    const spy = vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
    try {
      expect((await provider.callApi('hello')).output).toBe('answer');
      const args = execute.mock.calls.find(([, args]) => args[0] === 'build')![1];
      const binary = args[args.indexOf('-o') + 1];
      expect(path.basename(binary)).toBe(filename);
      expect(execute.mock.lastCall?.[0]).toBe(binary);
    } finally {
      spy.mockRestore();
    }
  });

  it('identifies a script by its relative path and function unless given an id', () => {
    const plain = new GolangProvider('main.go');
    expect(plain.id()).toBe('golang:main.go:default');
    expect(plain.config).toEqual({});
    const named = new GolangProvider('file://main.go:CallApi', { config: { basePath: directory } });
    expect(named.id()).toBe('golang:main.go:CallApi');
    expect(new GolangProvider('main.go', { id: 'override' }).id()).toBe('override');
  });

  it('runs a nested package with the configured toolchain, environment and arguments', async () => {
    await fs.mkdir(path.join(directory, 'chat'));
    await fs.writeFile(path.join(directory, 'chat', 'reply.go'), 'package chat');
    const options = { config: { basePath: directory, goExecutable: 'custom-go' } };
    const named = new GolangProvider('file://chat/reply.go:CallApi', options);
    const prompt = "What's your name?";
    const context = { prompt: { raw: prompt, label: 'chat' }, vars: { locale: 'fr' } };
    execute.mockImplementation(async (file, args, { env, cwd }) => {
      expect(env?.PROMPTFOO_REVIEW_ENV_PROBE).toBe('file');
      if (args[0] === 'list' || args[0] === 'build') {
        expect(file).toBe('custom-go');
        if (args[0] === 'list') {
          const script = path.resolve(String(cwd), args.at(-1)!, 'reply.go');
          expect(await fs.readFile(script, 'utf8')).toBe('package chat');
          return { stdout: '{"Name":"chat","ImportPath":"example.com/provider/chat"}' };
        }
        expect(await fs.readFile(path.join(String(cwd), 'provider.go'), 'utf8')).toContain(
          'import provider "example.com/provider/chat"',
        );
        return { stdout: '' };
      }
      expect(args[1]).toBe('CallApi');
      expect(JSON.parse(args[2])).toEqual([prompt, options, context]);
      return { stdout, stderr: 'provider progress' };
    });

    const result = await cliState.withEnvFileOverrides({ PROMPTFOO_REVIEW_ENV_PROBE: 'file' }, () =>
      named.callApi(prompt, context),
    );
    expect(result).toEqual({ output: 'answer' });
  });

  it.each([false, true])('preserves reused caller context (frozen: %s)', async (frozen) => {
    const originalProvider = { id: () => 'original', callApi: vi.fn() };
    Object.assign(originalProvider, { self: originalProvider });
    const context: CallApiContextParams = {
      prompt: { raw: 'hello', label: 'greeting' },
      vars: { name: 'Ada' },
      evaluationId: 'context-eval',
      getCache: vi.fn(),
      logger: { debug: vi.fn() } as unknown as CallApiContextParams['logger'],
      filters: { upper: (value: string) => value.toUpperCase() },
      originalProvider,
    };
    context.test = { metadata: { context } };
    const originalContext = { ...context };
    if (frozen) {
      Object.freeze(context);
    }

    for (const prompt of ['first turn', 'second turn']) {
      await expect(provider.callApi(prompt, context)).resolves.toEqual({ output: 'answer' });
      expect(Object.keys(context)).toEqual(Object.keys(originalContext));
      for (const key of [
        'prompt',
        'vars',
        'evaluationId',
        'getCache',
        'logger',
        'filters',
        'originalProvider',
        'test',
      ] as const) {
        expect(context[key]).toBe(originalContext[key]);
      }
    }
    const executions = execute.mock.calls.filter(([command]) =>
      /golang_wrapper(?:\.exe)?$/.test(command),
    );
    expect(executions).toHaveLength(2);
    for (const [, args] of executions) {
      expect(JSON.parse(args[2])[2]).toEqual({
        prompt: context.prompt,
        vars: context.vars,
        evaluationId: 'context-eval',
        test: { metadata: {} },
      });
    }
  });

  it('keeps script arguments out of logs and execution errors', async () => {
    const logs = (['debug', 'info', 'warn', 'error'] as const).map((level) =>
      vi.spyOn(logger, level),
    );
    const secret = 'fake-config-marker';
    const chat = new GolangProvider(path.join(directory, 'main.go'), {
      config: { opaque: secret },
    });
    expect((await chat.callApi('hello')).output).toBe('answer');
    execute.mockImplementation(async (file, args) => {
      if (args[0] === 'list') {
        return packageInfo;
      }
      if (args[0] === 'build') {
        return { stdout: '' };
      }
      const cmd = [file, ...args].join(' ');
      throw Object.assign(new Error(`Command failed: ${cmd}\nprovider panic`), { cmd });
    });
    const failed = chat.callApi('fail');
    await expect(failed).rejects.toThrow('provider panic');
    await expect(failed).rejects.not.toThrow(secret);
    for (const log of logs) {
      expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
    }
  });

  it('requires an enclosing go.mod', async () => {
    // Avoid walking into an unrelated module above the user's temporary directory.
    vi.spyOn(files, 'pathExists').mockResolvedValue(false);
    await expect(provider.callApi('hello')).rejects.toThrow('Could not find go.mod');
  });

  it('bypasses a stored response when disabled and replaces it after the source changes', async () => {
    const script = path.join(directory, 'main.go');
    // Old keys omitted the function name and could replay another entry point.
    const relative = path.relative(process.cwd(), script);
    const legacy = `golang:${relative}:call_api:512843855fcc92a51c810b1b58e0731c01eac9a6a23c157bfa02aad71edffbe7:hello:{"config":{}}:undefined`;
    await getCache().set(legacy, '{"output":"other function"}');
    stdout = '{"output":"stored"}';
    expect(await provider.callApi('hello')).toEqual({ output: 'stored' });
    stdout = '{"output":"answer"}';
    const read = vi.spyOn(getCache(), 'get');
    expect(await withCacheEnabled(false, () => provider.callApi('hello'))).toEqual({
      output: 'answer',
    });
    expect(read).not.toHaveBeenCalled();
    execute.mockClear();
    expect(await provider.callApi('hello')).toEqual({ output: 'stored', cached: true });
    expect(execute).not.toHaveBeenCalled();
    await fs.appendFile(script, '\n// updated');
    expect(await provider.callApi('hello')).toEqual({ output: 'answer' });
    execute.mockClear();
    expect(await provider.callApi('hello')).toEqual({ output: 'answer', cached: true });
    expect(execute).not.toHaveBeenCalled();
  });

  it('hits the cache across eval runs that differ only in eval runtime vars', async () => {
    vi.stubEnv('PWD', directory);
    vi.stubEnv('OLDPWD', root);
    const callWithVars = (vars: Record<string, string | number>) =>
      provider.callApi('hello', { prompt: { raw: 'hello', label: 'test' }, vars });

    const first = await callWithVars({
      name: 'world',
      __evalId: 'eval-1',
      __evalStepId: 'test-1-prompt-0-repeat-0',
      __repeatIndex: 0,
    });
    // A filtered rerun shifts the test's position, which changes `__evalStepId`.
    const rerun = await callWithVars({
      name: 'world',
      __evalId: 'eval-2',
      __evalStepId: 'test-0-prompt-0-repeat-0',
      __repeatIndex: 0,
    });
    // Repeats are kept apart by the cache namespace that `runEval` sets.
    const repeat = await withCacheNamespace('repeat:1', () =>
      callWithVars({ name: 'world', __repeatIndex: 1 }),
    );
    const otherInput = await callWithVars({ name: 'there', __evalId: 'eval-2' });

    expect(first.cached).toBeFalsy();
    expect(rerun.cached).toBe(true);
    expect(repeat.cached).toBeFalsy();
    expect(otherInput.cached).toBeFalsy();
  });

  it('distinguishes script inputs when a filtered rerun moves a test', async () => {
    const call = (testIdx: number, tenant: string, temperature: number) =>
      provider.callApi('hello', {
        prompt: { raw: 'hello', label: 'test', config: { temperature } },
        test: { metadata: { tenant } },
        vars: { __evalId: `eval-${testIdx}` },
        evaluationId: `eval-${testIdx}`,
        testIdx,
      });
    expect((await call(0, 'red', 0)).cached).toBeFalsy();
    expect((await call(1, 'blue', 0)).cached).toBeFalsy();
    expect((await call(2, 'red', 1)).cached).toBeFalsy();
    expect((await call(3, 'red', 0)).cached).toBe(true);
  });

  it('ignores map order but never caches credentials or forced refreshes', async () => {
    const prompt = { raw: 'hello', label: 'test' };
    await provider.callApi('hello', { prompt, vars: { a: 1, b: 2 } });
    expect((await provider.callApi('hello', { prompt, vars: { b: 2, a: 1 } })).cached).toBe(true);
    const read = vi.spyOn(getCache(), 'get');
    const write = vi.spyOn(getCache(), 'set');
    await provider.callApi('hello', { prompt, vars: { apiKey: 'private-example' } });
    await provider.callApi('hello', { prompt, vars: { endpoint: '/chat?api_key=example' } });
    await provider.callApi('hello', { prompt, vars: {}, bustCache: true });
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('bypasses signed metadata and inline credentials without changing the Go input', async () => {
    vi.stubEnv(
      'PATH',
      ['/opt/node-gyp-bin', '/opt/tool.1.2.6-linux-amd64', '/usr/bin'].join(path.delimiter),
    );
    vi.stubEnv('MAX_TOKENS', '512');
    vi.stubEnv('MODEL_MAX_OUTPUT_TOKENS', '256');
    const ordinary = () => provider.callApi('https://example.com');
    // The prompt itself can end in "key" without naming a credential.
    await provider.callApi('monkey');
    expect((await provider.callApi('monkey')).cached).toBe(true);
    await ordinary();
    expect((await ordinary()).cached).toBe(true);
    const header = Buffer.from('{"alg":"HS256"}').toString('base64url');
    const jwt = `${header}.e30.synthetic`;
    const unencoded = Buffer.from('{"alg":"HS256","b64":false,"crit":["b64"]}').toString(
      'base64url',
    );
    const spaced = Buffer.from(' {"alg":"HS256"}').toString('base64url');
    const read = vi.spyOn(getCache(), 'get');
    const write = vi.spyOn(getCache(), 'set');
    for (const metadata of [
      { jwt },
      { assertion: jwt },
      { [jwt]: 'active' },
      { jwt: 'opaque' },
      { requestHeaders: [['Authorization', 'Token ' + 'q'.repeat(32)]] },
      { pairs: [['X-Client-Key', 'opaque']] },
      { options: [{ name: 'Authorization', value: 'opaque' }] },
      { headerName: 'Authorization', headerValue: 'opaque' },
      { note: JSON.stringify([['Authorization', 'opaque']]) },
      { descriptor: { field: 'Authorization', value: 'opaque' } },
      { clientKey: 'q'.repeat(32) },
      { config: { OAuthClientKey: 'opaque' } },
      { CLIENTKEY: 'opaque' },
      { apiKeys: 'opaque' },
      { accessTokens: 'opaque' },
      { openaiTokens: 'opaque' },
      { tokens: 'opaque' },
      { clientSecrets: 'opaque' },
      { passwords: 'opaque' },
      { clientKeys: 'opaque' },
      { apiKey2: 'opaque' },
      { '3rdPartyApiKey': 'opaque' },
      { tenantCookie: 'opaque' },
      { 'service.clientKey': 'opaque' },
      { note: 'Bearer short' },
      { note: 'Authorization:Bearer short' },
      { 'X-Tenant-Token': 'opaque' },
      { assertion: `${spaced}.e30.synthetic` },
      { assertion: `${header}..synthetic` },
      { assertion: `v1.${jwt}` },
      { assertion: `${unencoded}.hello world.synthetic` },
      { 'X-Auth-Header': 'opaque' },
      { 'X-Session-Id': 'opaque' },
      { note: 'X-Session-Id: opaque' },
      { note: JSON.stringify({ authorization: 'opaque' }) },
      { note: `session-${jwt}` },
      { note: `session-${spaced}..synthetic` },
      { note: 'Tenant-Access: opaque' },
      { note: 'http.extraHeader=Authorization: opaque' },
      { note: 'header=X-Tenant: opaque' },
      { note: 'Authentication: opaque' },
      { note: 'Tenant_Access: opaque' },
      { note: JSON.stringify(JSON.stringify({ authorization: 'opaque' })) },
      { note: JSON.stringify({ headers: { 'Tenant-Access': 'opaque' } }) },
      { note: JSON.stringify({ request: JSON.stringify({ authorization: 'opaque' }) }) },
      { note: '{"authorizati\\u006fn":"opaque"}' },
      { note: JSON.stringify({ model: 'sk-' + 'test'.repeat(6) }) },
      { note: 'token=synthetic' },
    ]) {
      await provider.callApi('hello', {
        prompt: { raw: 'hello', label: 'test' },
        test: { metadata },
        vars: {},
      });
      const [, args] = execute.mock.lastCall!;
      expect(JSON.parse(args[2])[2].test.metadata).toEqual(metadata);
    }
    await cliState.withEnvFileOverrides({ MODEL_SESSION: jwt }, () => provider.callApi('hello'));
    await cliState.withEnvFileOverrides({ MODEL_SETTINGS: '{"model":"local"}' }, () =>
      provider.callApi('hello'),
    );
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('never reads or stores replies with credentials in the subprocess environment', async () => {
    const read = vi.spyOn(getCache(), 'get');
    const write = vi.spyOn(getCache(), 'set');
    for (const account of ['first', 'second']) {
      await cliState.withEnvFileOverrides({ OPENAI_API_KEY: account }, () =>
        provider.callApi('hello'),
      );
      expect(execute.mock.lastCall?.[2].env?.OPENAI_API_KEY).toBe(account);
    }
    for (const key of [
      'clientKey',
      'CLIENTKEY',
      'apiKey2',
      'API_KEYS',
      'API_PASSWORDS',
      'CLIENT_SECRETS',
      'ACCESS_TOKENS',
      'GITHUB_TOKENS',
      'ACCESS_2_TOKENS',
      'CLIENTKEYS',
      'tenantCookie',
    ]) {
      await cliState.withEnvFileOverrides({ [key]: 'q'.repeat(32) }, () =>
        provider.callApi('hello'),
      );
    }
    for (const endpoint of [
      'https://user:pass@example.invalid',
      '//user:pass@example.invalid',
      '/chat?api_key=example',
      'Bearer example-credential-for-testing',
    ]) {
      await cliState.withEnvFileOverrides({ MODEL_ENDPOINT: endpoint }, () =>
        provider.callApi('hello'),
      );
    }
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('bypasses the cache when GOFLAGS can select a different build', async () => {
    await provider.callApi('hello');
    const read = vi.spyOn(getCache(), 'get');
    const write = vi.spyOn(getCache(), 'set');
    stdout = '{"output":"variant"}';
    const tagged = await cliState.withEnvFileOverrides({ GOFLAGS: '-tags=variant' }, () =>
      provider.callApi('hello'),
    );
    expect(tagged.output).toBe('variant');
    expect(execute.mock.lastCall?.[2].env?.GOFLAGS).toBe('-tags=variant');
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(await provider.callApi('hello')).toEqual({ output: 'answer', cached: true });
  });

  it('avoids reusing builds selected by cgo, architecture tags or persistent settings', async () => {
    const config = path.join(root, 'go', 'env');
    await fs.mkdir(path.dirname(config));
    await fs.writeFile(config, 'GOFLAGS=-tags=variant');
    const read = vi.spyOn(getCache(), 'get');
    const write = vi.spyOn(getCache(), 'set');
    for (const env of [
      { CGO_ENABLED: '0' },
      { GOAMD64: 'v2' },
      { GOENV: config },
      { GOROOT: root },
      { GOTOOLCHAIN: 'go1.26.1+path' },
      { GOWORK: 'off' },
      { GOFIPS140: 'latest' },
      { GO111MODULE: 'off' },
    ]) {
      await cliState.withEnvFileOverrides(env, () => provider.callApi('hello'));
    }
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('GOENV', undefined);
    vi.stubEnv('XDG_CONFIG_HOME', root);
    await provider.callApi('hello');
    vi.stubEnv('XDG_CONFIG_HOME', '');
    vi.stubEnv('HOME', '..');
    await provider.callApi('hello');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    await cliState.withEnvFileOverrides({ appdata: root }, () => provider.callApi('hello'));
    await cliState.withEnvFileOverrides({ GoEnv: config }, () => provider.callApi('hello'));
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    '//go:build !cgo\n\npackage main',
    '// +build linux,cgo\n\npackage main',
    '//go:build\u00a0cgo\n\npackage main',
    'package main\nimport "C"',
    'package main\nimport "\\x43"',
    'package main\nimport (\n`C`\n)',
  ])('avoids caching compiler-dependent sources (%s)', async (source) => {
    await fs.writeFile(path.join(directory, 'fallback.go'), source);
    const read = vi.spyOn(getCache(), 'get');
    const write = vi.spyOn(getCache(), 'set');
    await provider.callApi('hello');
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('still caches when a string mentions a build directive', async () => {
    await fs.writeFile(
      path.join(directory, 'main.go'),
      'package main\nconst example = "//go:build cgo"',
    );
    await provider.callApi('hello');
    expect(await provider.callApi('hello')).toEqual({ output: 'answer', cached: true });
  });

  it.each([
    [
      'helpers',
      'reply.go',
      'package helpers\nconst Reply = "A"',
      'package helpers\nconst Reply = "B"',
    ],
    ['vendor', 'modules.txt', '## explicit; go 1.21', '## explicit; go 1.22'],
  ])('invalidates results after %s/%s changes', async (folder, name, before, after) => {
    const helper = path.join(directory, folder, name);
    await fs.mkdir(path.dirname(helper));
    await fs.writeFile(helper, before);
    await provider.callApi('hello');
    expect((await provider.callApi('hello')).cached).toBe(true);
    await fs.writeFile(helper, after);
    expect((await provider.callApi('hello')).cached).toBeFalsy();
  });

  it('skips modules with assembly inputs that can include external files', async () => {
    await fs.writeFile(path.join(directory, 'answer_amd64.s'), '#include "value.h"');
    const read = vi.spyOn(getCache(), 'get');
    const write = vi.spyOn(getCache(), 'set');
    await provider.callApi('hello');
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('does not replay a raw negative zero as positive zero', async () => {
    const call = (number: number | object) =>
      provider.callApi('hello', {
        prompt: { raw: 'hello', label: 'test' },
        vars: { number },
      });
    stdout = '{"output":"negative"}';
    const negative = Reflect.get(JSON, 'rawJSON')('-0');
    expect((await call(negative)).output).toBe('negative');
    stdout = '{"output":"positive"}';
    expect((await call(0)).output).toBe('positive');
    expect((await call(0)).cached).toBe(true);
    stdout = '{"output":"negative"}';
    expect((await call(negative)).output).toBe('negative');
  });

  it('skips ambiguous keys that Go decodes as the same replacement character', async () => {
    const read = vi.spyOn(getCache(), 'get');
    const write = vi.spyOn(getCache(), 'set');
    await provider.callApi('hello', {
      prompt: { raw: 'hello', label: 'test' },
      vars: { [String.fromCharCode(0xd800)]: 'first', '\ufffd': 'last' },
    });
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('preserves the sign of zero in cached Go replies', async () => {
    stdout = '{"output":{"value":-0}}\n';
    const fresh = await provider.callApi('hello');
    expect(fresh.output).toEqual({ value: -0 });
    const replay = await provider.callApi('hello');
    expect(replay.cached).toBe(true);
    expect(replay.output).toEqual({ value: -0 });
  });

  it('uses the options serialized for Go when sorting the cache inputs', async () => {
    const call = (temperature: number) =>
      new GolangProvider(path.join(directory, 'main.go'), {
        config: { temperature: Object(temperature) },
      }).callApi('hello');
    await call(0);
    expect((await call(1)).cached).toBeFalsy();
    expect((await call(1)).cached).toBe(true);
  });

  it('ignores trace correlation but preserves user metadata in the cache key', async () => {
    const call = (id: string, tenant: string) =>
      provider.callApi('hello', {
        prompt: { raw: 'hello', label: 'test' },
        traceparent: 'trace-' + id,
        evaluationId: id,
        testCaseId: 'case-' + id,
        test: { metadata: { tracingEnabled: true, evaluationId: id, tenant } },
        vars: {},
      });
    await call('first', 'red');
    expect((await call('again', 'red')).cached).toBe(true);
    expect((await call('again', 'blue')).cached).toBeFalsy();
  });

  it('executes again after a provider error', async () => {
    stdout = '{"error":"rate limited"}';
    expect(await provider.callApi('hello')).toEqual({ error: 'rate limited' });
    stdout = '{"output":"retried"}';
    expect(await provider.callApi('hello')).toEqual({ output: 'retried' });
  });

  it.each(['get', 'set'] as const)('surfaces cache %s errors', async (operation) => {
    vi.spyOn(getCache(), operation).mockRejectedValueOnce(new Error('cache unavailable'));
    await expect(provider.callApi('hello')).rejects.toThrow('cache unavailable');
  });

  it('rejects malformed provider stdout and removes the copied module', async () => {
    stdout = 'not json';
    await expect(provider.callApi('hello')).rejects.toThrow(/Error running Golang script.*JSON/);
    expect(await fs.readdir(root)).toEqual(['module']);
  });

  it('surfaces failed Go commands and cleans up their workspace', async () => {
    execute.mockRejectedValueOnce(new Error('go not found'));
    await expect(provider.callApi('hello')).rejects.toThrow('go not found');
    expect(await fs.readdir(root)).toEqual(['module']);
  });

  it('requires the requested entry even when a sibling still defines a Go package', async () => {
    const script = path.join(directory, 'main.go');
    await fs.rename(script, path.join(directory, 'other.go'));
    const read = vi.spyOn(getCache(), 'get');
    await expect(provider.callApi('hello')).rejects.toMatchObject({ code: 'ENOENT', path: script });
    expect(read).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('fails before invoking Go if the source module disappears during cache lookup', async () => {
    vi.spyOn(getCache(), 'get').mockImplementationOnce(async () => {
      await fs.rm(directory, { recursive: true });
      return undefined;
    });
    await expect(provider.callApi('hello')).rejects.toThrow('ENOENT');
    expect(execute).not.toHaveBeenCalled();
  });

  it('fails before invoking Go if a module file cannot be copied to its workspace', async () => {
    const workspace = path.join(root, 'conflict');
    await fs.mkdir(path.join(workspace, 'main.go'), { recursive: true });
    vi.spyOn(fs, 'mkdtemp').mockResolvedValueOnce(workspace);
    await expect(provider.callApi('hello')).rejects.toThrow('main.go');
    expect(execute).not.toHaveBeenCalled();
    expect(await fs.readdir(root)).toEqual(['module']);
  });

  // The bundled wrapper currently only implements call_api. Check dispatch at the process boundary.
  it.each([
    ['callEmbeddingApi', 'call_embedding_api', { embedding: [1] }],
    ['callClassificationApi', 'call_classification_api', { classification: { positive: 1 } }],
  ] as const)(
    'dispatches %s even when the same prompt has a cached chat response',
    async (method, name, result) => {
      await provider.callApi('hello');
      stdout = JSON.stringify(result);
      expect(await provider[method]('hello')).toEqual(result);
      const [, args] = execute.mock.lastCall!;
      expect(args[1]).toBe(name);
      expect(JSON.parse(args[2])).toEqual(['hello', { config: {} }]);
    },
  );

  it.each(['list', 'build', 'execute'])(
    'aborts %s and waits for exit before cleanup',
    async (phase) => {
      const controller = new AbortController();
      const reason = new Error('embedding cancelled');
      const remove = vi.spyOn(fs, 'rm');
      let closed: { interrupted: boolean; removals: number } | undefined;
      execute.mockImplementation((_file, args, options) => {
        const current = args[0] === 'list' || args[0] === 'build' ? args[0] : 'execute';
        if (current !== phase) {
          return Promise.resolve(packageInfo);
        }
        // Ignore SIGTERM on POSIX after entry. A missed kill lets the command exit normally.
        const script = `process.on('SIGTERM', () => {});
console.log('ready');
setTimeout(() => {}, 5000);`;
        const running = runChild(process.execPath, ['-e', script], { signal: options.signal });
        running.child.stdout!.once('data', () => controller.abort(reason));
        running.child.once('close', (code) => {
          closed = { interrupted: code !== 0, removals: remove.mock.calls.length };
        });
        return running;
      });

      expect(provider.supportsEmbeddingCancellation).toBe(true);
      await expect(
        provider.callEmbeddingApi('hello', undefined, { abortSignal: controller.signal }),
      ).rejects.toBe(reason);
      expect(closed).toEqual({ interrupted: true, removals: 0 });
      expect(await fs.readdir(root)).toEqual(['module']);
    },
  );

  it('does not start an embedding subprocess after cancellation', async () => {
    const signal = AbortSignal.abort(new Error('already cancelled'));
    await expect(
      provider.callEmbeddingApi('hello', undefined, { abortSignal: signal }),
    ).rejects.toBe(signal.reason);
    expect(execute).not.toHaveBeenCalled();
  });
});
