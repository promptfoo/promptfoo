import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createDeferred, createTempDir, removeTempDir } from './util/utils';

vi.mock('../src/constants/build', () => ({ POSTHOG_KEY: 'fixture-key' }));

const request = vi.fn<typeof fetch>();
const report = 'https://r.promptfoo.app/';
const sdk = 'https://a.promptfoo.app/batch/';
const consent = 'https://api.promptfoo.dev/consent';
let dir: string;
let configFile: string;

function account(email: string, id = 'stored-id') {
  fs.writeFileSync(configFile, JSON.stringify({ id, account: { email } }));
}

beforeEach(() => {
  vi.resetModules();
  dir = createTempDir();
  configFile = path.join(dir, 'promptfoo.yaml');
  vi.stubEnv('IS_TESTING', undefined);
  vi.stubEnv('npm_package_version', '1.2.3');
  vi.stubEnv('PROMPTFOO_CONFIG_DIR', dir);
  request.mockReset().mockImplementation(async () => Response.json({}));
  vi.stubGlobal('fetch', request);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  removeTempDir(dir);
});

function jsonPosts(endpoint: string) {
  return request.mock.calls
    .filter(([url]) => url === endpoint)
    .map(([, options]) => {
      expect(options?.method).toBe('POST');
      expect(new Headers(options?.headers).get('content-type')).toBe('application/json');
      return JSON.parse(String(options?.body));
    });
}

async function batches() {
  const result = [];
  for (const [url, opts] of request.mock.calls) {
    if (url === sdk) {
      const body = opts!.body;
      const data =
        typeof body === 'string'
          ? body
          : gunzipSync(await new Response(body).arrayBuffer()).toString();
      result.push(...JSON.parse(data).batch);
    }
  }
  return result;
}

const posthog = () =>
  createRequire(import.meta.url)('posthog-node') as typeof import('posthog-node');

it('uses the account selected at initialization and refreshes its properties in both reporting channels', async () => {
  const ci = vi.spyOn(await import('../src/envars'), 'isCI').mockReturnValue(false);
  const sdkClient = vi.spyOn(posthog(), 'PostHog');
  const { default: telemetry } = await import('../src/telemetry');
  expect(fs.existsSync(configFile)).toBe(false);
  account('first@example.test');
  telemetry.initialize();
  telemetry.initialize();
  await vi.waitFor(async () => expect(await batches()).toHaveLength(1));
  account('second@example.test');
  vi.stubEnv('PROMPTFOO_API_KEY', 'private-marker');
  vi.stubEnv('NODE_ENV', 'production');
  ci.mockReturnValue(true);
  telemetry.record('eval_ran', { count: 0 });
  await telemetry.shutdown();
  expect(sdkClient).toHaveBeenCalledExactlyOnceWith(
    'fixture-key',
    expect.objectContaining({ flushInterval: 0 }),
  );
  const meta = {
    count: 0,
    packageVersion: '1.2.3',
    isRunningInCi: true,
    nodeVersion: process.version,
    nodeMajor: Number(process.version.split('.')[0].slice(1)),
    platform: process.platform,
    arch: process.arch,
  };
  const events = await batches();
  expect(events).toMatchObject([
    {
      event: '$identify',
      distinct_id: 'stored-id',
      properties: {
        $set: {
          email: 'first@example.test',
          isLoggedIntoCloud: false,
          authMethod: 'email',
          isRunningInCi: false,
        },
      },
    },
    {
      event: 'eval_ran',
      distinct_id: 'stored-id',
      properties: {
        ...meta,
        $set: {
          email: 'second@example.test',
          isLoggedIntoCloud: true,
          authMethod: 'api-key',
          isRunningInCi: true,
        },
      },
    },
  ]);
  expect(JSON.stringify(events)).not.toContain('private-marker');
  expect(jsonPosts(report)).toEqual([
    {
      event: 'eval_ran',
      environment: 'production',
      email: 'second@example.test',
      meta: { user_id: 'stored-id', ...meta },
    },
  ]);
});

it('initializes direct instances eagerly and supports a deferred identity', async () => {
  const { Telemetry } = await import('../src/telemetry');
  account('first@example.test', 'first-id');
  const eager = new Telemetry();
  const deferred = new Telemetry(false);
  account('second@example.test', 'second-id');
  deferred.record('eval_ran', {});
  await eager.shutdown();
  expect(await batches()).toMatchObject([
    { event: '$identify', distinct_id: 'first-id' },
    { event: '$identify', distinct_id: 'second-id' },
    { event: 'eval_ran', distinct_id: 'second-id' },
  ]);
});

it('does not send any event on opt-out', async () => {
  const load = vi.spyOn(Module.prototype, 'require');
  vi.stubEnv('PROMPTFOO_DISABLE_TELEMETRY', '1');
  const { default: telemetry } = await import('../src/telemetry');
  telemetry.initialize();
  await telemetry.identify();
  telemetry.record('eval_ran', { value: 'private-marker' });
  telemetry.record('command_used', { name: 'private-marker' });
  await telemetry.shutdown();
  expect(load).not.toHaveBeenCalledWith('posthog-node');
  expect(request).not.toHaveBeenCalled();
  expect(fs.existsSync(configFile)).toBe(false);
});

it('keeps the SDK unloaded during testing and unused shutdown, allowing later use', async () => {
  const load = vi.spyOn(Module.prototype, 'require');
  const { default: telemetry } = await import('../src/telemetry');
  await telemetry.shutdown();
  vi.stubEnv('IS_TESTING', '1');
  telemetry.record('eval_ran', {});
  await telemetry.shutdown();
  expect(load).not.toHaveBeenCalledWith('posthog-node');
  vi.stubEnv('IS_TESTING', undefined);
  const delivery = createDeferred<Response>();
  request.mockImplementation((url) =>
    url === sdk ? delivery.promise : Promise.resolve(Response.json({})),
  );
  telemetry.record('command_used', {});
  expect(load).toHaveBeenCalledWith('posthog-node');
  const done = vi.fn();
  const closing = telemetry.shutdown().then(done);
  try {
    await vi.waitFor(async () =>
      expect(await batches()).toMatchObject([{ event: 'command_used' }]),
    );
    expect(done).not.toHaveBeenCalled();
  } finally {
    delivery.resolve(Response.json({}));
    await closing;
  }
});

it('reports independently when SDK initialization fails', async () => {
  const make = vi.spyOn(posthog(), 'PostHog').mockImplementation(function () {
    throw new Error('unavailable');
  });
  const { default: telemetry } = await import('../src/telemetry');
  telemetry.record('eval_ran', { count: 4 });
  expect(make).toHaveBeenCalled();
  expect(jsonPosts(report)).toMatchObject([{ event: 'eval_ran', meta: { count: 4 } }]);
});

it('continues reporting through SDK errors and attempts shutdown only once', async () => {
  const proto = posthog().PostHog.prototype;
  const fail = () => {
    throw new Error('unavailable');
  };
  const identify = vi.spyOn(proto, 'identify').mockImplementation(fail);
  const capture = vi.spyOn(proto, 'capture').mockImplementation(fail);
  const shutdown = vi.spyOn(proto, 'shutdown').mockRejectedValue(new Error('cannot close'));
  const { default: telemetry } = await import('../src/telemetry');
  telemetry.record('eval_ran', {});
  await Promise.all([telemetry.shutdown(), telemetry.shutdown()]);
  expect(identify).toHaveBeenCalled();
  expect(capture).toHaveBeenCalled();
  expect(shutdown).toHaveBeenCalledOnce();
  expect(jsonPosts(report)).toMatchObject([{ event: 'eval_ran' }]);
});

it('keeps a failed SDK flush from rejecting the command', async () => {
  const flush = vi
    .spyOn(posthog().PostHog.prototype, 'flush')
    .mockRejectedValue(new Error('cannot send'));
  const { default: telemetry } = await import('../src/telemetry');
  telemetry.record('eval_ran', {});
  expect(flush).toHaveBeenCalled();
  expect(jsonPosts(report)).toMatchObject([{ event: 'eval_ran' }]);
  flush.mockRestore();
  await telemetry.shutdown();
});

it('completes shutdown of the latest singleton once when the host exits after a reload', () => {
  const script = `
    import { setImmediate } from 'node:timers/promises';
    let receipt;
    for (const revision of ['old', 'current']) {
      const { default: telemetry } = await import('./src/telemetry.ts?' + revision);
      telemetry.shutdown = async () => {
        receipt ??= setImmediate();
        await receipt;
        console.log(revision);
      };
    }
  `;
  const stdout = execFileSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script],
    {
      cwd: new URL('../', import.meta.url),
      encoding: 'utf8',
      timeout: 15_000,
    },
  );
  expect(stdout.trim()).toBe('current');
});

async function startReport() {
  vi.stubEnv('IS_TESTING', '1');
  const { default: telemetry } = await import('../src/telemetry');
  vi.useFakeTimers();
  telemetry.record('eval_ran', {});
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledOnce();
  return request.mock.calls[0][1]!.signal!;
}

function waitForAbort(signal: AbortSignal) {
  return new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

async function expectOneSecondDeadline(signal: AbortSignal) {
  await vi.advanceTimersByTimeAsync(999);
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal.aborted).toBe(true);
}

it('aborts a report when the server stalls before sending headers', async () => {
  request.mockImplementation((_, options) => waitForAbort(options!.signal!));
  await expectOneSecondDeadline(await startReport());
  expect(request).toHaveBeenCalledOnce();
});

it('keeps the deadline active after headers arrive until the body is disposed', async () => {
  const cancel = vi.fn(() => waitForAbort(request.mock.calls[0][1]!.signal!));
  request.mockResolvedValue(new Response(new ReadableStream({ cancel })));
  const signal = await startReport();
  expect(cancel).toHaveBeenCalledOnce();
  await expectOneSecondDeadline(signal);
});

it('disarms the deadline if the reporting request fails', async () => {
  request.mockRejectedValue(new Error('offline'));
  const signal = await startReport();
  expect(vi.getTimerCount()).toBe(0);
  expect(signal.aborted).toBe(false);
});

it.each(['resolves', 'rejects'])(
  'disposes a transient 503 without retrying and disarms the deadline when cancellation %s',
  async (outcome) => {
    const cancel = vi.fn();
    if (outcome === 'rejects') {
      cancel.mockRejectedValue(new Error('stream disconnected'));
    }
    const body = new ReadableStream({ cancel });
    request.mockResolvedValue(
      new Response(body, { status: 503, statusText: 'Service Unavailable' }),
    );
    const signal = await startReport();
    expect(cancel).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(signal.aborted).toBe(false);
  },
);

it('sends consent and its source during opt-out with a one-second request deadline', async () => {
  vi.stubEnv('PROMPTFOO_DISABLE_TELEMETRY', '1');
  const { default: telemetry } = await import('../src/telemetry');
  const email = 'person@example.test';
  vi.useFakeTimers();
  request.mockImplementation((_, options) => waitForAbort(options!.signal!));
  const start = Date.now();
  const pending = telemetry.saveConsent(email, { source: 'cli' }).then(() => Date.now() - start);
  await expectOneSecondDeadline(request.mock.calls[0][1]!.signal!);
  expect(await pending).toBe(1000);
  expect(request).toHaveBeenCalledOnce();
  expect(jsonPosts(consent)).toEqual([{ email, metadata: { source: 'cli' } }]);
});

it('surfaces failed consent in debug logs without interrupting the caller', async () => {
  const { default: telemetry } = await import('../src/telemetry');
  const { default: logger } = await import('../src/logger');
  const log = vi.spyOn(logger, 'debug');
  const email = 'person@example.test';
  request
    .mockResolvedValueOnce(new Response(null, { status: 503, statusText: 'Busy' }))
    .mockRejectedValueOnce(new Error('offline'));
  await telemetry.saveConsent(email);
  expect(jsonPosts(consent)).toEqual([{ email }]);
  expect(log).toHaveBeenCalledWith(expect.stringContaining('Busy'));
  await telemetry.saveConsent(email);
  expect(log).toHaveBeenCalledWith(expect.stringContaining('offline'));
});

it('exposes telemetry event validation and version defaults to deep imports', async () => {
  const { TELEMETRY_EVENTS, TelemetryEventSchema } = await import('../src/telemetry');
  const event = { event: 'webui_api', properties: { ok: true, count: 0, tags: ['api'] } };
  expect(TELEMETRY_EVENTS).toContain('webui_api');
  expect(TelemetryEventSchema.parse(event)).toEqual({ ...event, packageVersion: '1.2.3' });
});

it.each(['0', '1'])('honors the telemetry flag %s', async (flag) => {
  vi.stubEnv('PROMPTFOO_DISABLE_TELEMETRY', flag);
  const { default: telemetry, isTelemetryEnabled } = await import('../src/telemetry');
  expect(isTelemetryEnabled()).toBe(flag === '0');
  expect(telemetry.isTelemetryEnabled()).toBe(flag === '0');
  expect(telemetry.disabled).toBe(flag === '1');
});
