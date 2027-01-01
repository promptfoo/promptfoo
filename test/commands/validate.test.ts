import fs from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { Command } from 'commander';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { disableCache, enableCache, isCacheEnabled } from '../../src/cache';
import cliState from '../../src/cliState';
import { validateCommand } from '../../src/commands/validate';
import * as env from '../../src/envars';
import logger from '../../src/logger';
import { EchoProvider } from '../../src/providers/echo';
import { doRemoteGrading } from '../../src/remoteGrading';
import { withCloudProviderResolver } from '../../src/util/cloud';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

vi.mock('../../src/remoteGrading', () => ({ doRemoteGrading: vi.fn() }));
vi.mock('../../src/logger');
vi.mock('../../src/telemetry');
const url = 'https://target.invalid/path';
const credentialUrl = url + '?api_key=private-value';
const gatewayUrl = url + '/auth/opaquegateway7294/v1?api_key=private-value';
const cloudId = '75ace86b-df4a-48e5-828e-70d93649a326';
let dir: string;
let defaultFile: string | undefined;
let analyzer: object;
let requests: { headers: Headers; body?: string }[];
const cfg = { prompts: ['Check {{q}}'], providers: ['echo'], tests: [{ vars: { q: 'hello' } }] };
function write(name: string, data: string) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, data);
  return file;
}
const config = (value: object = cfg, name = 'config.json') => write(name, JSON.stringify(value));
const target = (...args: string[]) => run('target', ...args);

beforeEach(() => {
  dir = createTempDir();
  defaultFile = undefined;
  const cache = isCacheEnabled();
  const code = process.exitCode;
  const base = cliState.basePath;
  onTestFinished(() => {
    process.exitCode = code;
    cliState.basePath = base;
    if (cache) {
      enableCache();
    } else {
      disableCache();
    }
    vi.restoreAllMocks();
    removeTempDir(dir);
  });
  onTestFinished(
    mockProcessEnv({
      PROMPTFOO_DISABLE_REMOTE_GENERATION: 'false',
      PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION: 'false',
      PROMPTFOO_DISABLE_TELEMETRY: 'true',
    }),
  );
  requests = [];
  analyzer = { message: 'endpoint ok' };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
    if ([url, credentialUrl, gatewayUrl].includes(String(input))) {
      requests.push({
        headers: new Headers(options?.headers),
        body: options?.body as string | undefined,
      });
      return Response.json({ answer: 'reply-' + requests.length });
    }
    if (String(input).endsWith('/api/v1/providers/test')) {
      return Response.json(analyzer);
    }
    throw new Error('unexpected fetch ' + input);
  });
  vi.mocked(doRemoteGrading).mockResolvedValue({ pass: true, score: 1, reason: 'recalled' });
});

async function run(...args: string[]) {
  const program = new Command();
  validateCommand(program, {}, defaultFile);
  process.exitCode = 0;
  for (const log of [logger.info, logger.error, logger.warn, logger.debug]) {
    vi.mocked(log).mockClear();
  }
  await program.parseAsync(['validate', ...args], { from: 'user' });
  const output = (log: typeof logger.info) =>
    stripVTControlCharacters(
      vi
        .mocked(log)
        .mock.calls.map(([line]) => line)
        .join('\n'),
    );
  return {
    code: process.exitCode,
    info: output(logger.info),
    error: output(logger.error),
    warning: output(logger.warn),
    debug: output(logger.debug),
  };
}

it('validates the default file and honors an explicit file without calling the target', async () => {
  const call = vi.spyOn(EchoProvider.prototype, 'callApi');
  defaultFile = config();
  expect(await run()).toMatchObject({
    code: 0,
    info: expect.stringContaining('Configuration is valid'),
  });
  const invalid = config({ ...cfg, evaluateOptions: { maxConcurrency: 'wrong' } }, 'bad.json')
    .split(path.sep)
    .join('/');
  const result = await run('config', '-c', invalid);
  expect(result.code).toBe(1);
  expect(result.error).toContain('Configuration validation error');
  expect(result.error).toContain(invalid);
  expect(result.error).toContain('maxConcurrency');
  expect(call).not.toHaveBeenCalled();
});

it('rejects an otherwise valid config whose loaded provider lacks callApi', async () => {
  write('stub.cjs', "module.exports=class { id(){return 'stub';} };");
  const result = await run('config', '-c', config({ ...cfg, providers: ['file://stub.cjs'] }));
  expect(result.code).toBe(1);
  expect(result.error).toContain('Test suite validation error');
  expect(result.error).toContain('callApi');
});

it('warns with setup instructions when no config is supplied outside CI', async () => {
  vi.spyOn(env, 'isCI').mockReturnValue(false);
  const result = await run();
  expect(result.code).toBe(1);
  expect(result.warning).toContain('Failed to validate configuration');
  expect(result.warning).toContain('promptfooconfig');
  expect(result.warning).toContain('init');
});

it.each([
  ['config', 'validate'],
  ['target', 'load'],
])('reports the %s resolution failure with its cause', async (command, verb) => {
  const missing = await run(command, '-c', config({ ...cfg, providers: [] }));
  expect(missing.code).toBe(1);
  expect(missing.error).toContain('Failed to ' + verb + ' configuration');
  expect(missing.error).toContain('at least 1 provider');
  const malformed = await run(command, '-c', write('broken.json', '{'));
  expect(malformed.code).toBe(1);
  expect(malformed.error).toContain('Failed to ' + verb + ' configuration');
});

it.each([
  [0, '0'],
  [false, 'false'],
  ['', '""'],
  [BigInt(7), '7'],
  ['a'.repeat(98), '"' + 'a'.repeat(98) + '"'],
  ['a'.repeat(105), '"' + 'a'.repeat(99) + '...'],
] as const)('accepts %s and shows a bounded response preview (#9644)', async (output, preview) => {
  vi.spyOn(EchoProvider.prototype, 'callApi').mockResolvedValue({ output });
  const result = await target('-t', 'echo');
  expect(result.code, result.error).toBe(0);
  const line = result.info.split('\n').find((v) => v.trim().startsWith('Response:'));
  expect(line?.trim()).toBe('Response: ' + preview);
  expect(result.info).toContain('Tests: 1 passed');
  expect(result.warning + result.error).not.toContain('Connectivity test');
});

it.each([null, undefined])('rejects missing provider output (%s)', async (output) => {
  vi.spyOn(EchoProvider.prototype, 'callApi').mockResolvedValue({ output });
  expect(await target('-t', 'echo')).toMatchObject({
    code: 1,
    info: expect.stringContaining('No output received'),
    warning: expect.stringContaining('Connectivity test'),
  });
});

it('reports a provider error, a thrown error and a success when testing every configured target', async () => {
  const call = vi.spyOn(EchoProvider.prototype, 'callApi');
  call
    .mockResolvedValueOnce({ output: 'partial', error: 'offline' })
    .mockRejectedValueOnce(new Error('timed out'));
  const file = config({
    ...cfg,
    providers: [
      { id: 'echo', label: 'one' },
      { id: 'echo', label: 'two' },
      { id: 'echo', label: 'three' },
    ],
  });
  const result = await target('-c', file);
  expect(result.code).toBe(1);
  expect(result.error).toContain('offline');
  expect(result.error).toContain('timed out');
  expect(result.info).toContain('Tests: 1 passed, 2 failed');
});

it('reports missing arguments and target loading errors', async () => {
  expect(await target()).toMatchObject({
    code: 1,
    error: expect.stringContaining('specify either -t'),
  });
  const missing = 'file://' + path.join(dir, 'absent.cjs');
  expect(await target('--target', missing)).toMatchObject({
    code: 1,
    error: expect.stringContaining('absent.cjs'),
  });
});

const http = {
  id: 'http',
  config: {
    url,
    method: 'POST',
    body: { text: '{{prompt}}', session: '{{sessionId}}' },
    headers: { 'X-Client': 'ours' },
    transformResponse: 'json.answer',
  },
};

it('uses the supplied target but masks its URL credentials in the header and summary', async () => {
  const safe = url + '?api_key=%5BREDACTED%5D';
  const result = await target('-t', credentialUrl);
  expect(result.code, result.error).toBe(0);
  expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input) === credentialUrl)).toBe(true);
  expect(result.info).toContain('Target: ' + safe);
  expect(result.info).toContain('Provider: ' + safe);
  expect(result.info).toContain('  ' + safe);
  expect(result.info).not.toContain('private-value');
});

it('validates a configured URL with silent requests and includes both connectivity and session results', async () => {
  const provider = { id: url, config: { ...http.config, url: undefined } };
  const result = await target('-c', config({ ...cfg, providers: [provider] }));
  expect(result.code, result.error).toBe(0);
  expect(result.info).toContain('connectivity: passed, session: passed');
  expect(requests).toHaveLength(3);
  expect(requests.map((r) => r.headers.get('x-promptfoo-silent'))).toEqual([
    'true',
    'true',
    'true',
  ]);
});

it.each([cloudId, '0191ab19-7d3a-7e7c-8c22-3651cd50e791'])(
  'calls the provider identified by cloud target %s',
  async (id) => {
    const result = await withCloudProviderResolver(
      () => ({ id: 'echo' }),
      () => target('--target', id),
    );
    expect(result.code, result.error).toBe(0);
    expect(result.info).toContain('Response: "Hello, world!"');
  },
);

it('resolves a cloud target, preserves its body and headers and reports a session failure', async () => {
  vi.mocked(doRemoteGrading).mockResolvedValue({
    pass: false,
    score: 0,
    reason: 'forgot first request',
  });
  const result = await withCloudProviderResolver(
    (id) => {
      expect(id).toBe(cloudId);
      return http;
    },
    () => target('-t', cloudId),
  );
  expect(result.code, result.error).toBe(1);
  expect(result.info).toContain('forgot first request');
  expect(result.info).toContain('connectivity: passed, session: failed');
  expect(requests).toHaveLength(3);
  expect(requests[0].headers.get('x-client')).toBe('ours');
  expect(requests[0].headers.get('x-promptfoo-silent')).toBe('true');
  const [first, second] = requests.slice(1).map((r) => JSON.parse(String(r.body)));
  expect(first.text).toBeTruthy();
  expect(second.text).not.toBe(first.text);
  expect(first.session).toBeTruthy();
  expect(second.session).toBe(first.session);
});

it('skips the session after a connectivity error and reports the underlying cause', async () => {
  analyzer = { error: 'gateway unavailable' };
  const result = await target('-c', config({ ...cfg, providers: [http] }));
  expect(result.code).toBe(1);
  expect(result.error).toContain('gateway unavailable');
  expect(result.info).toContain('connectivity: failed, session: skipped');
  expect(requests).toHaveLength(1);
});

it('limits a failing HTTP validation request to one retry even with a higher provider limit', async () => {
  onTestFinished(mockProcessEnv({ PROMPTFOO_REQUEST_BACKOFF_MS: '0' }));
  vi.spyOn(Math, 'random').mockReturnValue(0);
  vi.mocked(fetch)
    .mockRejectedValueOnce(new Error('offline'))
    .mockRejectedValueOnce(new Error('offline'));
  analyzer = { error: 'offline' };
  const provider = { ...http, config: { ...http.config, maxRetries: 5 } };
  const result = await target('-c', config({ ...cfg, providers: [provider] }));
  expect(result.code).toBe(1);
  expect(vi.mocked(fetch).mock.calls.filter(([input]) => String(input) === url)).toHaveLength(2);
});

it('sends string env values to a relative stateless provider and reports its suggestions (#11386)', async () => {
  analyzer = {
    changes_needed: true,
    changes_needed_reason: 'answer nested',
    changes_needed_suggestions: ['map answer'],
  };
  write(
    'custom.cjs',
    `module.exports = class {
    constructor({config, env}) { this.config = config; this.env = env; }
    id() { return 'custom'; }
    async callApi() {
      const {url, method, headers} = this.config;
      const body = JSON.stringify([this.env.MY_PORT, this.env.MY_FLAG]);
      const res = await fetch(url, {method, headers, body});
      return {output:(await res.json()).answer,metadata:{transformedRequest:{url, method}}};
    }
  };`,
  );
  const file = config({
    ...cfg,
    env: { MY_PORT: 18789, MY_FLAG: true },
    providers: [
      { id: 'file://custom.cjs', config: { url: gatewayUrl, method: 'POST', stateful: false } },
      'echo',
    ],
  });
  const result = await target('-c', file);
  expect(result.code, result.error).toBe(0);
  expect(result.info).toContain('answer nested');
  expect(result.info).toContain('map answer');
  expect(result.info).toContain('Tests: 2 passed, 2 skipped');
  expect(result.info).toContain('target is stateless');
  expect(result.warning).toContain('Connectivity test');
  expect(result.debug).toContain('URL: ' + url + '/auth/%5BREDACTED%5D/v1?api_key=%5BREDACTED%5D');
  expect(JSON.stringify(vi.mocked(logger.debug).mock.calls)).not.toMatch(/opaque|private-value/);
  expect(result.debug).toContain('Method: POST');
  expect(requests).toHaveLength(1);
  expect(JSON.parse(String(requests[0].body))).toEqual(['18789', 'true']);
  expect(requests[0].headers.get('x-promptfoo-silent')).toBe('true');
});

it('finishes and reports the summary if the analyzer supplies a malformed suggestion list', async () => {
  analyzer = { changes_needed: true, changes_needed_suggestions: 'invalid-list' };
  const result = await target('-c', config({ ...cfg, providers: [http] }));
  expect(result.code, result.error).toBe(0);
  expect(result.info).not.toContain('invalid-list');
  expect(result.info).toContain('Tests: 2 passed');
});
