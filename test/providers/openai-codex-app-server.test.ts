import { getEventListeners } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { SpanStatusCode } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import logger from '../../src/logger';
import { OpenAICodexAppServerProvider } from '../../src/providers/openai/codex-app-server';
import { OpenInterpreterProvider } from '../../src/providers/openinterpreter';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { mockProcessEnv } from '../util/utils';
import { createMockAppServer, type MockAppServer, waitForMessage } from './appServerTestUtils';
import { interceptSpawn } from './openai/codexFixture';
import { installTracerSpy } from './openai/tracing';

import type { CodexAppServerConfig } from '../../src/providers/openai/codex-app-server';
import type { CallApiContextParams } from '../../src/types/index';

function createProvider(config: CodexAppServerConfig = {}) {
  return new OpenAICodexAppServerProvider({ config });
}

function promptContext(
  config: Record<string, unknown> | CodexAppServerConfig,
): CallApiContextParams {
  return { prompt: { raw: '{{input}}', label: 'Request', config }, vars: {} };
}

const spawn = vi.fn();

function enqueueServer(options?: Parameters<typeof createMockAppServer>[0]) {
  const server = createMockAppServer(options);
  spawn.mockReturnValueOnce(server.proc);
  return server;
}

function sendRequest(
  server: MockAppServer,
  id: number | string,
  method: string,
  params: Record<string, unknown>,
) {
  server.send({ id, method, params });
  return waitForMessage(server, (message) => message.id === id && message.method === undefined);
}

function exitServer(server: MockAppServer, code: number, signal: NodeJS.Signals | null = null) {
  server.proc.exitCode = code;
  server.proc.emit('exit', code, signal);
}

async function reply(server: MockAppServer, method: string, result: unknown = {}) {
  const request = await server.next(method);
  server.send({ id: request.id, result });
  return request;
}

async function acceptTurn(server: MockAppServer, threadId: string, turnId: string) {
  const start = await reply(server, 'turn/start', { turn: { id: turnId, status: 'inProgress' } });
  expect(start.params.threadId).toBe(threadId);
  return (output: string) => completeTurn(server, threadId, turnId, output);
}

async function unsubscribe(server: MockAppServer, threadId: string) {
  const request = await reply(server, 'thread/unsubscribe', { status: 'unsubscribed' });
  expect(request.params.threadId).toBe(threadId);
}

function completeTurn(server: MockAppServer, threadId: string, turnId: string, delta?: string) {
  if (delta !== undefined) {
    server.send({
      method: 'item/agentMessage/delta',
      params: { threadId, turnId, itemId: 'message_' + turnId, delta },
    });
  }
  server.send({
    method: 'turn/completed',
    params: { threadId, turn: { id: turnId, status: 'completed', items: [], error: null } },
  });
}

// Let the mock acknowledge startup RPCs, then drive the stream during a real callApi.
async function startMockTurn(
  config: CodexAppServerConfig = {},
  prompt = 'Hello',
  context?: CallApiContextParams,
) {
  const threadId = config.thread_id ?? 'thr_mock';
  const ids = { threadId, turnId: 'turn_mock' };
  const server = enqueueServer({ autoReplyThread: threadId, holdTurn: true });
  const provider = createProvider(config);
  const result = provider.callApi(prompt, context);
  await server.next('turn/start');

  const notify = (method: string, params: Record<string, unknown>) =>
    server.send({ method, params: { ...ids, ...params } });

  return {
    ids,
    provider,
    server,
    stdout: server.stdout,
    result,
    sent: (method: string) => server.requests(method)[0],
    notify,
    item: (item: Record<string, unknown>) => notify('item/completed', { item }),
    request: (id: number, method: string, params: Record<string, unknown> = {}) =>
      sendRequest(server, id, method, { ...ids, ...params }),
    complete(delta?: string) {
      completeTurn(server, threadId, ids.turnId, delta);
      return result;
    },
  };
}

// Let the queued call run up to its next pending RPC.
const flushRequests = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('OpenAICodexAppServerProvider', () => {
  let restoreEnv: () => void;

  beforeEach(() => {
    restoreEnv = mockProcessEnv({ OPENAI_API_KEY: undefined, CODEX_API_KEY: undefined });
    vi.clearAllMocks();
    interceptSpawn(spawn.mockReset());
  });

  afterEach(async () => {
    await providerRegistry.shutdownAll();
    cliState.setActiveOtlpReceiver();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    restoreEnv();
  });

  it.each([undefined, 'thr_receipt'])(
    'disables environment access for every turn on thread %s',
    async (threadId) => {
      const server = enqueueServer({
        autoReplyThread: 'thr_receipt',
        threadEnvironments: [],
      });
      const provider = createProvider({ environment_access: false, thread_id: threadId });

      expect((await provider.callApi('Read the receipt')).error).toBeUndefined();
      const [threadRequest] = server.requests(threadId ? 'thread/resume' : 'thread/start');
      if (threadId) {
        expect(threadRequest.params).not.toHaveProperty('environments');
      } else {
        expect(threadRequest.params.environments).toEqual([]);
      }
      expect(server.requests('turn/start')[0].params.environments).toEqual([]);
    },
  );

  it.each([
    { threadEnvironments: undefined },
    { threadEnvironments: null },
    { threadEnvironments: [{ environmentId: 'local' }] },
  ])(
    'refuses to run a turn if the server reports $threadEnvironments for disabled environment access',
    async ({ threadEnvironments }) => {
      const server = enqueueServer({ autoReplyThread: 'thr_receipt', threadEnvironments });
      const provider = createProvider({ environment_access: false });
      expect((await provider.callApi('Read the receipt')).error).toContain(
        'did not confirm an empty thread environment list',
      );
      expect(server.requests('turn/start')).toHaveLength(0);
    },
  );

  it('reuses the automatic thread when a row spells out default environment access', async () => {
    const server = enqueueServer({
      autoReplyThread: 'thr_default',
      threadStartIds: ['thr_default', 'thr_restricted'],
      threadEnvironments: [],
    });
    const provider = createProvider({ persist_threads: true });
    const prompt = 'Continue the conversation';
    for (const environment_access of [undefined, true, undefined, false]) {
      const result = await provider.callApi(prompt, promptContext({ environment_access }));
      expect(result.metadata?.codexAppServer.threadId).toBe(
        environment_access === false ? 'thr_restricted' : 'thr_default',
      );
    }
    const starts = server.requests('thread/start');
    expect(starts).toHaveLength(2);
    expect(starts[0].params).not.toHaveProperty('environments');
    expect(starts[1].params.environments).toEqual([]);
  });

  it.each([undefined, () => undefined])(
    'inherits provider restrictions when a composed prompt config supplies %s',
    async (unset) => {
      const server = enqueueServer({
        autoReplyThread: 'thr_programmatic',
        threadEnvironments: [],
      });
      const sandboxPolicy = {
        type: 'readOnly',
        access: { type: 'restricted', readableRoots: ['/workspace/{{folder}}'] },
        networkAccess: false,
      };
      const provider = createProvider({ environment_access: false, sandbox_policy: sandboxPolicy });
      const call = (prompt: string, config: Record<string, unknown>) =>
        provider.callApi(prompt, {
          prompt: { raw: prompt, label: 'composed', config },
          vars: { folder: 'receipts' },
        });
      const overrides = { environment_access: unset, sandbox_policy: unset };
      const image = JSON.stringify([{ type: 'localImage', path: 'receipt.png' }]);
      expect((await call(image, overrides)).error).toContain('environment_access: false');
      expect(spawn).not.toHaveBeenCalled();
      expect((await call('Read the receipt', overrides)).error).toBeUndefined();
      const messages = server.messages();
      expect(messages.find((msg) => msg.method === 'thread/start')?.params.environments).toEqual(
        [],
      );
      expect(messages.find((msg) => msg.method === 'turn/start')?.params).toMatchObject({
        environments: [],
        sandboxPolicy: {
          ...sandboxPolicy,
          access: { type: 'restricted', readableRoots: ['/workspace/receipts'] },
        },
      });
    },
  );

  it.each([null, 'false'])(
    'rejects a supplied non-boolean environment access value %s',
    async (value) => {
      const provider = createProvider({ environment_access: false });
      const result = await provider.callApi(
        'Read the receipt',
        promptContext({ environment_access: value }),
      );
      expect(result.error).toContain('Invalid OpenAI Codex app-server config: environment_access');
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it('does not send a turn if Codex resumes an unexpected thread ID', async () => {
    const server = enqueueServer();
    const pending = createProvider({ thread_id: 'expected' }).callApi('Hello');
    await reply(server, 'initialize');
    await reply(server, 'thread/resume', { thread: { id: 'other' } });
    expect((await pending).error).toContain('different thread');
    expect(server.requests('turn/start')).toHaveLength(0);
  });

  it('requires the experimental protocol to disable environment access', () => {
    expect(() => createProvider({ environment_access: false, experimental_api: false })).toThrow(
      /requires the experimental/,
    );
  });

  it.each([undefined, 'thr_receipt'])(
    'releases a rejected persistent thread and verifies it again on retry (thread_id: %s)',
    async (threadId) => {
      const threadEnvironments = [{ environmentId: 'local' }];
      const server = enqueueServer({ autoReplyThread: 'thr_receipt', threadEnvironments });
      const provider = createProvider({
        environment_access: false,
        persist_threads: true,
        thread_id: threadId,
        thread_cleanup: threadId ? 'archive' : 'none',
      });
      const prompt = 'Read the receipt';
      expect((await provider.callApi(prompt)).error).toContain(
        'did not confirm an empty thread environment list',
      );
      const requests = () => server.messages().map((message) => message.method);
      expect(requests()).toContain('thread/unsubscribe');
      expect(requests()).not.toContain('thread/archive');
      expect(requests()).not.toContain('turn/start');

      threadEnvironments.length = 0;
      expect((await provider.callApi(prompt)).error).toBeUndefined();
      const acquire = threadId ? 'thread/resume' : 'thread/start';
      expect(requests().filter((method) => method === acquire)).toHaveLength(2);
      expect(requests().filter((method) => method === 'turn/start')).toHaveLength(1);
    },
  );

  it.each([{ reject: true }, { reject: false }])(
    'restores an explicit subscription after a nonpersistent resume (rejected: $reject)',
    async ({ reject }) => {
      const threadId = 'thr_shared';
      const server = enqueueServer({
        autoReplyThread: threadId,
        threadEnvironments: [{ environmentId: 'local' }],
      });
      const provider = createProvider({
        persist_threads: true,
        thread_id: threadId,
        developer_instructions: 'original instructions',
      });
      const prompt = 'Read the receipt';
      expect((await provider.callApi(prompt)).error).toBeUndefined();
      const oneOff = await provider.callApi(
        prompt,
        promptContext({
          thread_id: threadId,
          persist_threads: false,
          environment_access: !reject,
          developer_instructions: 'one-off instructions',
        }),
      );
      if (reject) {
        expect(oneOff.error).toContain('did not confirm an empty thread environment list');
      } else {
        expect(oneOff.error).toBeUndefined();
      }

      // The one-off resume changed the active instructions, even if it never started a turn.
      const beforeRetry = server.messages().length;
      expect((await provider.callApi(prompt)).error).toBeUndefined();
      const retry = server.messages().slice(beforeRetry);
      const reacquired = retry.find((msg) =>
        ['thread/start', 'thread/resume'].includes(msg.method),
      );
      expect(reacquired?.params.developerInstructions).toBe('original instructions');
      expect(retry.findIndex((msg) => msg.method === 'turn/start')).toBeGreaterThan(
        retry.indexOf(reacquired),
      );
    },
  );

  it.each([
    { ephemeral: true, overrides: {}, allowed: true },
    { ephemeral: true, overrides: { environment_access: false }, allowed: false },
    { ephemeral: false, overrides: {}, allowed: true },
    { ephemeral: false, overrides: { developer_instructions: 'Different' }, allowed: false },
    { ephemeral: true, overrides: { model_reasoning_effort: 'high' }, allowed: false },
    { ephemeral: true, overrides: { reasoning_summary: 'detailed' }, allowed: false },
    { ephemeral: true, overrides: { network_access_enabled: true }, allowed: false },
    {
      ephemeral: true,
      overrides: {
        collaboration_mode: {
          mode: 'plan',
          settings: { model: 'gpt-5.4', reasoning_effort: 'low', developer_instructions: null },
        },
      },
      allowed: false,
    },
    { ephemeral: true, overrides: { output_schema: { type: 'string' } }, allowed: true },
  ])(
    'preserves the automatic conversation ID with $overrides (ephemeral: $ephemeral)',
    async ({ ephemeral, overrides, allowed }) => {
      const originalId = 'thr_original';
      const server = enqueueServer({
        autoReplyThread: originalId,
        threadStartIds: [originalId, 'thr_replacement'],
        threadEnvironments: [{ environmentId: 'local' }],
      });
      const provider = createProvider({ persist_threads: true, ephemeral });
      const prompt = 'Continue the conversation';
      const first = await provider.callApi(prompt);
      expect(first.metadata?.codexAppServer.threadId).toBe(originalId);
      const explicit = await provider.callApi(
        prompt,
        promptContext({
          thread_id: first.metadata?.codexAppServer.threadId,
          persist_threads: false,
          ...overrides,
        }),
      );
      if (allowed) {
        expect(explicit.metadata?.codexAppServer.threadId).toBe(originalId);
      } else {
        expect(explicit.error).toContain('Cannot change resume settings');
      }
      const next = await provider.callApi(prompt);
      expect(next.metadata?.codexAppServer.threadId).toBe(originalId);
      const methods = server.messages().map((msg) => msg.method);
      expect(methods.filter((method) => method === 'thread/start')).toHaveLength(1);
      expect(methods).not.toContain('thread/resume');
      expect(methods).not.toContain('thread/unsubscribe');
      const turns = server.requests('turn/start');
      expect(turns).toHaveLength(allowed ? 3 : 2);
      if ('output_schema' in overrides) {
        expect(turns[1].params.outputSchema).toEqual(overrides.output_schema);
        expect(turns[2].params).not.toHaveProperty('outputSchema');
      }
    },
  );

  it('compares nested settings by value when borrowing an automatic subscription', async () => {
    const threadId = 'thr_canonical_settings';
    const server = enqueueServer({
      autoReplyThread: threadId,
    });
    const provider = createProvider({
      persist_threads: true,
      sandbox_policy: { type: 'readOnly', networkAccess: false },
    });
    const prompt = 'Read the receipt';
    expect((await provider.callApi(prompt)).metadata?.codexAppServer.threadId).toBe(threadId);

    const borrower = await provider.callApi(
      prompt,
      promptContext({
        thread_id: threadId,
        persist_threads: false,
        sandbox_policy: { networkAccess: false, type: 'readOnly' },
      }),
    );
    expect(borrower.error).toBeUndefined();
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(server.requests('thread/start')).toHaveLength(1);
    expect(server.requests('thread/resume')).toHaveLength(0);
    expect(server.requests('turn/start')).toHaveLength(2);
  });

  it.each([
    {
      name: 'dotted and nested settings',
      firstConfig: { 'history.max_bytes': 1000, history: { max_bytes: 2000 } },
      secondConfig: { history: { max_bytes: 2000 }, 'history.max_bytes': 1000 },
      firstFlags: ['history.max_bytes=1000', 'history.max_bytes=2000'],
    },
    {
      name: 'legacy and canonical flag names',
      firstConfig: { use_legacy_landlock: false, 'features.use_legacy_landlock': true },
      secondConfig: { 'features.use_legacy_landlock': true, use_legacy_landlock: false },
      firstFlags: ['use_legacy_landlock=false', 'features.use_legacy_landlock=true'],
    },
    {
      name: 'whitespace around keys',
      firstConfig: { 'history.max_bytes': 1000, ' history.max_bytes ': 2000 },
      secondConfig: { ' history.max_bytes ': 2000, 'history.max_bytes': 1000 },
      firstFlags: ['history.max_bytes=1000', ' history.max_bytes =2000'],
    },
  ])(
    'keeps processes separate when changing the order of $name',
    async ({ firstConfig, secondConfig, firstFlags }) => {
      const threadId = 'thr_cli_order';
      enqueueServer({ autoReplyThread: threadId });
      enqueueServer({ autoReplyThread: threadId });
      const provider = createProvider();
      const prompt = 'Read the receipt';
      const call = (cli_config: Record<string, unknown>) =>
        provider.callApi(prompt, promptContext({ cli_config }));
      expect((await call(firstConfig)).error).toBeUndefined();
      expect((await call(secondConfig)).error).toBeUndefined();
      expect(spawn).toHaveBeenCalledTimes(2);
      const flags = spawn.mock.calls.map(([, args]) =>
        (args as string[]).filter((arg) => firstFlags.includes(arg)),
      );
      expect(flags).toEqual([firstFlags, [...firstFlags].reverse()]);
    },
  );

  it('checks a transient caller against the latest sticky settings of an explicit owner', async () => {
    const threadId = 'thr_explicit_settings';
    const server = enqueueServer({ autoReplyThread: threadId });
    const provider = createProvider({ thread_id: threadId, persist_threads: true });
    const prompt = 'Read the receipt';
    const call = (config: Record<string, unknown>) =>
      provider.callApi(prompt, promptContext(config));
    expect((await call({})).error).toBeUndefined();

    for (const overrides of [
      { model_reasoning_effort: 'high' },
      { sandbox_policy: { type: 'dangerFullAccess' } },
      { developer_instructions: 'One-off profile', model_reasoning_effort: 'high' },
    ]) {
      expect((await call({ persist_threads: false, ...overrides })).error).toBeDefined();
    }
    expect((await call({})).error).toBeUndefined();
    expect((await call({ model_reasoning_effort: 'high' })).error).toBeUndefined();
    expect((await call({})).error).toBeUndefined();
    expect((await call({ persist_threads: false })).error).toContain('Cannot change turn settings');
    expect(
      (await call({ persist_threads: false, model_reasoning_effort: 'high' })).error,
    ).toBeUndefined();

    const turns = server.requests('turn/start');
    expect(turns.map((msg) => msg.params.effort)).toEqual([
      undefined,
      undefined,
      'high',
      undefined,
      'high',
    ]);
    expect(turns.every((msg) => msg.params.sandboxPolicy.type === 'readOnly')).toBe(true);
    expect(server.requests('thread/resume')).toHaveLength(1);
    expect(server.requests('thread/unsubscribe')).toHaveLength(0);
  });

  it('tracks model and effort inside the active collaboration mode when lending an explicit thread', async () => {
    const threadId = 'thr_plan_settings';
    const server = enqueueServer({ autoReplyThread: threadId });
    const provider = createProvider({
      thread_id: threadId,
      persist_threads: true,
      model: 'base-model',
    });
    const call = (config: Record<string, unknown>) =>
      provider.callApi('Continue', promptContext(config));
    const plan = (model: string, effort: string) => ({
      collaboration_mode: {
        mode: 'plan',
        settings: { model, reasoning_effort: effort, developer_instructions: 'Keep the plan.' },
      },
    });
    // The preset wins over the same request's standalone model and effort.
    expect(
      (await call({ ...plan('plan-model', 'high'), model_reasoning_effort: 'low' })).error,
    ).toBeUndefined();
    expect(
      (await call({ persist_threads: false, ...plan('plan-model', 'high') })).error,
    ).toBeUndefined();
    // The configured model alone now replaces the preset's model, while retaining high effort.
    expect((await call({})).error).toBeUndefined();
    expect((await call({ persist_threads: false, ...plan('plan-model', 'high') })).error).toContain(
      'Cannot change turn settings',
    );
    expect(
      (await call({ persist_threads: false, ...plan('base-model', 'high') })).error,
    ).toBeUndefined();
    expect((await call({ model_reasoning_effort: 'low' })).error).toBeUndefined();
    expect((await call({ persist_threads: false, ...plan('base-model', 'high') })).error).toContain(
      'Cannot change turn settings',
    );
    expect(
      (await call({ persist_threads: false, ...plan('base-model', 'low') })).error,
    ).toBeUndefined();
    expect(server.requests('thread/resume')).toHaveLength(1);
    expect(server.requests('turn/start')).toHaveLength(6);
  });

  it('requires an owner to reestablish fields whose changes were not acknowledged', async () => {
    const threadId = 'thr_unknown_settings';
    const server = enqueueServer({ autoReplyThread: threadId });
    const provider = createProvider({ thread_id: threadId, persist_threads: true });
    const call = (config: Record<string, unknown>) =>
      provider.callApi('Continue', promptContext(config));
    expect((await call({})).error).toBeUndefined();
    vi.spyOn(server.proc.stdin, 'write').mockImplementationOnce((chunk: unknown) => {
      const request = JSON.parse(String(chunk));
      expect(request.method).toBe('turn/start');
      queueMicrotask(() =>
        server.send({ id: request.id, error: { code: -32000, message: 'unconfirmed' } }),
      );
      return true;
    });
    expect((await call({ model_reasoning_effort: 'high' })).error).toContain('unconfirmed');
    expect((await call({ reasoning_summary: 'concise' })).error).toBeUndefined();
    const borrower = { persist_threads: false, reasoning_summary: 'concise' };
    expect((await call(borrower)).error).toContain('Cannot change turn settings');
    expect((await call({ ...borrower, model_reasoning_effort: 'high' })).error).toContain(
      'Cannot change turn settings',
    );
    expect((await call({ model_reasoning_effort: 'low' })).error).toBeUndefined();
    expect((await call({ ...borrower, model_reasoning_effort: 'low' })).error).toBeUndefined();
  });

  it('keeps a cached explicit subscription when a one-off caller requests the same settings', async () => {
    const threadId = 'thr_borrowed';
    const server = enqueueServer({ autoReplyThread: threadId, threadEnvironments: [] });
    const provider = createProvider({
      thread_id: threadId,
      persist_threads: true,
      environment_access: false,
    });
    const prompt = 'Read the receipt';
    expect((await provider.callApi(prompt)).error).toBeUndefined();
    expect(
      (await provider.callApi(prompt, promptContext({ persist_threads: false }))).error,
    ).toBeUndefined();
    expect((await provider.callApi(prompt)).error).toBeUndefined();
    const methods = server.messages().map((msg) => msg.method);
    expect(methods.filter((method) => method === 'thread/resume')).toHaveLength(1);
    expect(methods.filter((method) => method === 'turn/start')).toHaveLength(3);
    expect(methods).not.toContain('thread/unsubscribe');
  });

  it('preserves a restricted explicit thread across persistence and process options', async () => {
    const threadId = '01a24031-1353-7d01-bceb-2d4e4fe8b21e';
    const server = enqueueServer({ autoReplyThread: threadId, threadEnvironments: [] });
    const other = enqueueServer({ autoReplyThread: threadId });
    const fresh = enqueueServer({ autoReplyThread: threadId });
    const provider = createProvider({ thread_id: threadId, persist_threads: true });
    const prompt = 'Read the receipt';
    const call = (config: Record<string, unknown>) =>
      provider.callApi(prompt, promptContext(config));

    expect((await call({ environment_access: false })).error).toBeUndefined();
    for (const persist_threads of [false, true]) {
      for (const overrides of [
        { environment_access: true },
        { environment_access: false, developer_instructions: 'Different instructions' },
        {},
      ]) {
        expect((await call({ persist_threads, ...overrides })).error).toContain(
          'environment_access: false',
        );
      }
    }
    expect(
      (await call({ persist_threads: false, cli_env: { RECEIPT_PROFILE: 'other' } })).error,
    ).toContain('environment_access: false');
    expect((await call({ reuse_server: false })).error).toContain('environment_access: false');
    for (const alias of [
      threadId.toUpperCase(),
      threadId.replaceAll('-', ''),
      `{${threadId}}`,
      `urn:uuid:${threadId}`,
    ]) {
      expect((await call({ thread_id: alias })).error).toContain('environment_access: false');
    }
    expect(
      (
        await call({
          thread_id: threadId.toUpperCase(),
          persist_threads: false,
          environment_access: false,
        })
      ).error,
    ).toBeUndefined();
    expect((await call({ environment_access: false })).error).toBeUndefined();
    const messages = server.messages();
    expect(other.requests('thread/resume')).toHaveLength(0);
    expect(fresh.requests('thread/resume')).toHaveLength(0);
    expect(messages.filter((msg) => msg.method === 'thread/resume')).toHaveLength(1);
    expect(messages.some((msg) => msg.method === 'thread/unsubscribe')).toBe(false);
    expect(
      messages.filter((msg) => msg.method === 'turn/start').map((msg) => msg.params.environments),
    ).toEqual([[], [], []]);
  });

  it('honors a later restriction even for the original automatic subscription', async () => {
    const thread_id = 'thr_shared';
    const first = enqueueServer({ autoReplyThread: thread_id });
    const other = enqueueServer({ autoReplyThread: thread_id, threadEnvironments: [] });
    const provider = createProvider({
      persist_threads: true,
      ephemeral: false,
      thread_pool_size: 4,
    });
    const call = (config: CodexAppServerConfig, prompt = 'Hello') =>
      provider.callApi(prompt, promptContext(config));
    const restricted = { thread_id, cli_env: { PROFILE: 'restricted' }, environment_access: false };
    expect((await call({})).error).toBeUndefined();
    expect((await call(restricted)).error).toBeUndefined();
    for (const config of [{ thread_id }, {}]) {
      const result = await call(
        config,
        JSON.stringify([{ type: 'localImage', path: '/private.png' }]),
      );
      expect(result.error).toContain('environment_access: false');
    }
    expect(first.requests('turn/start')).toHaveLength(1);
    expect((await call(restricted)).error).toBeUndefined();
    expect(other.requests('thread/resume')).toHaveLength(1);
  });

  it('leaves a cached subscription on another process intact during a one-off resume', async () => {
    const threadId = 'thr_two_processes';
    const original = enqueueServer({ autoReplyThread: threadId });
    const other = enqueueServer({ autoReplyThread: threadId });
    const provider = createProvider({ thread_id: threadId, persist_threads: true });
    const prompt = 'Read the receipt';
    expect((await provider.callApi(prompt)).error).toBeUndefined();
    const result = await provider.callApi(
      prompt,
      promptContext({ persist_threads: false, cli_env: { RECEIPT_PROFILE: 'other' } }),
    );
    expect(result.error).toBeUndefined();
    expect((await provider.callApi(prompt)).error).toBeUndefined();
    expect(original.requests('thread/resume')).toHaveLength(1);
    expect(original.requests('thread/unsubscribe')).toHaveLength(0);
    expect(other.requests('thread/unsubscribe')).toHaveLength(1);
  });

  it('queues a matching explicit caller behind an active automatic turn', async () => {
    const turn = await startMockTurn({ persist_threads: true });
    const { threadId } = turn.ids;
    const resume = (config: CodexAppServerConfig) =>
      turn.provider.callApi('Continue', promptContext({ thread_id: threadId, ...config }));
    const conflicting = await resume({
      persist_threads: false,
      developer_instructions: 'Different',
    });
    expect(conflicting.error).toContain('another turn is using it');
    const matching = resume({});
    await flushRequests();
    expect(turn.server.requests('turn/start')).toHaveLength(1);
    expect((await turn.complete()).error).toBeUndefined();
    await turn.server.next('turn/start');
    completeTurn(turn.server, threadId, turn.ids.turnId);
    expect((await matching).error).toBeUndefined();
    expect(turn.server.requests('thread/resume')).toHaveLength(0);
    expect(turn.server.requests('thread/unsubscribe')).toHaveLength(0);
  });

  it.each([
    { type: 'localImage', path: '/private/screenshot.png' },
    { type: 'local_image', path: '../screenshot.png' },
    { type: 'image', url: 'https://example.com/screenshot.png' },
    { type: 'image', url: 'http://example.com/screenshot.png' },
    { type: 'image', url: 'data:image/png' },
    { type: 'image', url: 'file:///private/screenshot.png' },
    { type: 'image', url: '/private/screenshot.png' },
    { type: 'image', url: '../screenshot.png' },
    { type: 'skill', name: 'skill', path: '/private/SKILL.md' },
    { type: 'mention', name: 'file', path: 'file:///private/screenshot.png' },
    { type: 'mention', name: 'file', path: '/private/screenshot.png' },
  ])(
    'rejects an unsupported attachment ($type) before starting Codex with environment access disabled',
    async (attachment) => {
      const provider = createProvider({ environment_access: false });
      const prompt = JSON.stringify([
        { type: 'text', text: 'Describe the attachment' },
        attachment,
      ]);
      expect((await provider.callApi(prompt)).error).toContain('environment_access: false');
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it('forwards inline images and configured mentions with environment access disabled', async () => {
    const server = enqueueServer({ autoReplyThread: 'thr_safe', threadEnvironments: [] });
    const provider = createProvider({ environment_access: false });
    const attachments = [
      {
        type: 'image',
        url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4Ky/IcsKcYY9cD6/MOQAgWQSO2gWoggAAAABJRU5ErkJggg==',
      },
      { type: 'mention', name: 'connector', path: 'app://connector/resource' },
      { type: 'mention', name: 'reader', path: 'mcp://receipt' },
      { type: 'mention', name: 'plugin', path: 'plugin://my-plugin' },
    ];
    const text = { type: 'text', text: 'Review these inputs' };
    const spans = installTracerSpy();
    const prompt = JSON.stringify([text, ...attachments]);
    expect(
      (await provider.callApi(prompt, { vars: {}, prompt: { raw: prompt, label: prompt } })).error,
    ).toBeUndefined();
    const recorded = JSON.stringify(spans.map((s) => s.attributes));
    expect(recorded).toContain(text.text);
    expect(recorded).not.toContain('iVBORw0');
    expect(recorded).not.toContain('mcp://receipt');
    expect(server.requests('turn/start')[0].params.input).toEqual([
      { ...text, text_elements: [] },
      ...attachments,
    ]);
  });

  it.each([
    { status: 'completed', error: null, spanStatus: { code: SpanStatusCode.OK } },
    {
      status: 'failed',
      error: { message: 'Lookup failed' },
      spanStatus: { code: SpanStatusCode.ERROR, message: 'Lookup failed' },
    },
  ])(
    'records the span status for a $status MCP tool call',
    async ({ status, error, spanStatus }) => {
      const spans = installTracerSpy();
      const turn = await startMockTurn();
      turn.item({
        type: 'mcpToolCall',
        id: 'call',
        server: 'inventory',
        tool: 'lookup_order',
        status,
        error,
      });
      await turn.complete();
      expect(spans.find((s) => s.name === 'mcp inventory/lookup_order')?.status).toEqual(
        spanStatus,
      );
    },
  );

  it('identifies MCP and dynamic tools on their execution spans', async () => {
    const spans = installTracerSpy();
    const turn = await startMockTurn();
    turn.item({ id: 'lookup', type: 'mcpToolCall', server: 'inventory', tool: 'lookup_order' });
    turn.item({ id: 'search', type: 'dynamicToolCall', tool: 'search_documents' });
    await turn.complete();

    expect(
      spans
        .filter((span) => span.attributes['gen_ai.operation.name'] === 'execute_tool')
        .map((span) => span.attributes['gen_ai.tool.name']),
    ).toEqual(['lookup_order', 'search_documents']);
  });

  it.each([
    [undefined, 'http/json', 'json'],
    ['json', 'http/json', 'json'],
    ['protobuf', 'http/protobuf', 'binary'],
  ] as const)(
    'routes native app-server spans to the eval receiver accepting %s',
    async (format, envProtocol, exporterProtocol) => {
      await cliState.withRequestTracingConfig(
        {
          enabled: true,
          otlp: {
            http: {
              enabled: true,
              host: '127.0.0.2',
              port: 14318,
              acceptFormats: format ? [format] : undefined,
            },
          },
        },
        async () => {
          const turn = await startMockTurn({ deep_tracing: true });
          await turn.complete();
        },
      );
      const [, args, { env }] = spawn.mock.calls[0];
      expect(env).toMatchObject({
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.2:14318',
        OTEL_EXPORTER_OTLP_PROTOCOL: envProtocol,
      });
      expect(args).toContain(
        'otel.trace_exporter.otlp-http.endpoint="http://127.0.0.2:14318/v1/traces"',
      );
      expect(args).toContain('otel.trace_exporter.otlp-http.protocol="' + exporterProtocol + '"');
    },
  );

  it('routes app-server telemetry to the receiver actually shared by overlapping evals', async () => {
    cliState.setActiveOtlpReceiver({ host: '127.0.0.2', port: 14318, acceptFormats: ['protobuf'] });
    await cliState.withRequestTracingConfig(
      {
        enabled: true,
        otlp: { http: { enabled: true, host: '127.0.0.3', port: 24318, acceptFormats: ['json'] } },
      },
      async () => {
        const turn = await startMockTurn({ deep_tracing: true });
        await turn.complete();
      },
    );

    expect(spawn.mock.calls[0][2].env).toMatchObject({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.2:14318',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
    });
  });

  it('initializes with safe defaults and validates config strictly', () => {
    const provider = new OpenAICodexAppServerProvider();

    expect(provider.id()).toBe('openai:codex-app-server');
    expect(provider.requiresApiKey()).toBe(false);

    const create = (config: Record<string, unknown>) =>
      new OpenAICodexAppServerProvider({ config });
    expect(() => create({ sandbox_mode: 'readonly' })).toThrow(
      /Invalid OpenAI Codex app-server config: sandbox_mode/,
    );
    expect(() => create({ sandboxMode: 'read-only' })).toThrow(
      /Invalid OpenAI Codex app-server config: \(root\)/,
    );
    expect(() => create({ service_tier: 'auto' })).toThrow(
      /Invalid OpenAI Codex app-server config: service_tier/,
    );
    expect(() => create({ personality: 'chatgpt' })).toThrow(
      /Invalid OpenAI Codex app-server config: personality/,
    );
    expect(() => create({ model: 'gpt-5.6-terra', model_reasoning_effort: 'ultra' })).not.toThrow();
    expect(() => create({ model: 'gpt-5.6-luna', model_reasoning_effort: 'max' })).not.toThrow();
  });

  it('runs a complete stdio app-server turn and normalizes the response', async () => {
    const collaboration = {
      mode: 'plan' as const,
      settings: {
        model: 'gpt-5.5',
        reasoning_effort: 'none' as const,
        developer_instructions: null,
      },
    };
    const turn = await startMockTurn(
      {
        apiKey: 'test-api-key',
        codex_path_override: '/usr/local/bin/codex',
        model: 'gpt-5.5',
        service_tier: 'fast',
        model_reasoning_effort: 'none',
        reasoning_summary: 'detailed',
        personality: 'friendly',
        approvals_reviewer: 'auto_review',
        base_instructions: 'You are evaluating repository quality.',
        developer_instructions: 'Return concise, actionable output.',
        collaboration_mode: collaboration,
        thread_cleanup: 'none',
      },
      'Summarize this repo',
    );
    const { server, provider } = turn;
    const handshake = [
      'initialize',
      'initialized',
      'account/login/start',
      'thread/start',
      'turn/start',
    ];
    expect(
      server
        .messages()
        .map(({ method }) => method)
        .filter((method) => handshake.includes(method)),
    ).toEqual(handshake);
    expect(turn.sent('initialize').params).toMatchObject({
      clientInfo: { name: 'promptfoo_codex_app_server' },
      capabilities: { experimentalApi: true },
    });
    expect(turn.sent('account/login/start').params).toEqual({
      type: 'apiKey',
      apiKey: 'test-api-key',
    });
    expect(turn.sent('thread/start').params).toMatchObject({
      approvalPolicy: 'never',
      sandbox: 'read-only',
      ephemeral: true,
      model: 'gpt-5.5',
      serviceTier: 'fast',
      baseInstructions: 'You are evaluating repository quality.',
      developerInstructions: 'Return concise, actionable output.',
      personality: 'friendly',
      approvalsReviewer: 'auto_review',
    });
    expect(turn.sent('turn/start').params).toMatchObject({
      threadId: 'thr_mock',
      approvalsReviewer: 'auto_review',

      sandboxPolicy: { type: 'readOnly', access: { type: 'fullAccess' }, networkAccess: false },
      input: [{ type: 'text', text: 'Summarize this repo', text_elements: [] }],
      approvalPolicy: 'never',
      model: 'gpt-5.5',
      serviceTier: 'fast',
      effort: 'none',
      summary: 'detailed',
      personality: 'friendly',
      collaborationMode: collaboration,
    });
    turn.notify('thread/tokenUsage/updated', {
      tokenUsage: {
        last: { inputTokens: 10, cachedInputTokens: 2, outputTokens: 5, reasoningOutputTokens: 0 },
      },
    });
    turn.item({ type: 'agentMessage', id: 'item_msg', text: 'Final response' });
    const result = await turn.complete();

    expect(result.output).toBe('Final response');
    expect(result.sessionId).toBe('thr_mock');
    expect(result.tokenUsage).toEqual({
      prompt: 10,
      completion: 5,
      total: 15,
      cached: 2,
      completionDetails: { reasoning: 0 },
    });
    expect(result.cost).toBeCloseTo(0.000191, 10);
    expect(result.metadata?.codexAppServer).toMatchObject({
      threadId: 'thr_mock',
      turnId: 'turn_mock',
      model: 'gpt-5.5',
      sandboxMode: 'read-only',
      approvalPolicy: 'never',
      itemCounts: { agentMessage: 1 },
      notificationCount: 3,
    });
    expect(JSON.parse(result.raw as string)).toMatchObject({
      output: 'Final response',
      tokenUsage: {
        last: {
          inputTokens: 10,
          cachedInputTokens: 2,
          outputTokens: 5,
        },
      },
    });
    expect(spawn).toHaveBeenCalledWith(
      '/usr/local/bin/codex',
      ['app-server', '--listen', 'stdio://'],
      expect.objectContaining({
        env: expect.objectContaining({
          OPENAI_API_KEY: 'test-api-key',
          CODEX_API_KEY: 'test-api-key',
        }),
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
    );

    expect(turn.sent('thread/unsubscribe')).toBeUndefined();
    expect(turn.sent('thread/archive')).toBeUndefined();
    await provider.cleanup();
    expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');
  });

  describe('on Windows', () => {
    const originalPlatform = process.platform;
    const cwd = process.cwd();
    let npmBinDir: string;
    let entrypoint: string;
    let restoreEnvironment: () => void;

    beforeEach(() => {
      restoreEnvironment = mockProcessEnv(
        Object.fromEntries(
          Object.keys(process.env)
            .filter((key) =>
              ['PATH', 'NODEFAULTCURRENTDIRECTORYINEXEPATH'].includes(key.toUpperCase()),
            )
            .map((key) => [key, undefined]),
        ),
      );
      npmBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo codex & npm-'));
      entrypoint = path.join(npmBinDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      fs.mkdirSync(path.dirname(entrypoint), { recursive: true });
      fs.writeFileSync(entrypoint, '');
      fs.writeFileSync(path.join(npmBinDir, 'codex.cmd'), '');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    });

    afterEach(() => {
      process.chdir(cwd);
      restoreEnvironment();
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      fs.rmSync(npmBinDir, { recursive: true, force: true });
    });

    function writeNative(directory = 'native', executable = 'codex.exe') {
      const dir = path.join(npmBinDir, directory);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, executable), '');
      return dir;
    }

    async function getSpawnCall(config: Record<string, unknown>) {
      spawn.mockImplementation(() => {
        throw new Error('spawn stub');
      });
      await new OpenAICodexAppServerProvider({ config }).callApi('Hello');
      return spawn.mock.calls[0];
    }

    it.each(['global', '.BIN'])('runs a %s npm installation with Node', async (directory) => {
      const binDirectory =
        directory === 'global' ? npmBinDir : path.join(npmBinDir, 'node_modules', directory);
      fs.mkdirSync(binDirectory, { recursive: true });
      fs.writeFileSync(path.join(binDirectory, 'codex.cmd'), '');

      const [command, args, options] = await getSpawnCall({ cli_env: { PATH: binDirectory } });

      expect(command).toBe(process.execPath);
      expect(args).toEqual([entrypoint, 'app-server', '--listen', 'stdio://']);
      expect(options).toEqual({
        env: expect.objectContaining({ PATH: binDirectory }),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    });

    it('discovers npm through an inherited mixed-case PATH name', async () => {
      mockProcessEnv({ PaTh: npmBinDir });

      const [command, args] = await getSpawnCall({ inherit_process_env: true });

      expect(command).toBe(process.execPath);
      expect(args[0]).toBe(entrypoint);
    });

    it.each([
      ['PATH', 'PaTh'],
      ['PaTh', 'Path'],
    ])('uses %s before %s when child PATH keys conflict', async (firstKey, laterKey) => {
      const nativeBinDir = writeNative();

      const [command, args] = await getSpawnCall({
        cli_env: { [laterKey]: nativeBinDir, [firstKey]: npmBinDir },
      });

      expect(command).toBe(process.execPath);
      expect(args[0]).toBe(entrypoint);
    });

    it('falls back to parent PATH when a file env leaves child PATH absent', async () => {
      mockProcessEnv({ PaTh: npmBinDir });

      const [command, args, options] = await cliState.withEnvFileOverrides(
        { PATH: undefined },
        () => getSpawnCall({}),
      );

      expect(Object.keys(options.env).some((key) => key.toUpperCase() === 'PATH')).toBe(false);
      expect(command).toBe(process.execPath);
      expect(args[0]).toBe(entrypoint);
    });

    it('preserves an explicitly empty child PATH instead of using parent PATH', async () => {
      mockProcessEnv({ PaTh: npmBinDir });

      const [command] = await getSpawnCall({ cli_env: { PATH: '' } });

      expect(command).toBe('codex');
    });

    it('passes shell metacharacters literally to Node without a shell', async () => {
      const value = 'spaces & | < > ^ %PATH% "quotes"';
      const [command, args, options] = await getSpawnCall({
        cli_env: { PATH: npmBinDir },
        cli_config: { model: value },
      });

      expect(command).toBe(process.execPath);
      expect(args).toEqual([
        entrypoint,
        'app-server',
        '--listen',
        'stdio://',
        '-c',
        `model=${JSON.stringify(value)}`,
      ]);
      expect(options.shell).toBeUndefined();
    });

    it.each([
      ['a bare Codex command', () => 'codex'],
      ['a bare Codex shim', () => 'codex.cmd'],
      ['a custom Codex wrapper', () => path.join(npmBinDir, 'codex.cmd')],
      ['a bare interpreter command', () => 'interpreter'],
      ['a native executable', () => path.join(npmBinDir, 'codex.exe')],
    ])('preserves %s supplied as an explicit override', async (_label, getCommand) => {
      // A custom wrapper can set environment variables before launching its adjacent npm package.
      fs.writeFileSync(path.join(npmBinDir, 'codex.cmd'), '@set CUSTOM_CODEX_ENV=enabled');
      const command = getCommand();

      const [spawnCommand, args] = await getSpawnCall({
        codex_path_override: command,
        cli_env: { PATH: npmBinDir },
      });

      expect(spawnCommand).toBe(command);
      expect(args).toEqual(['app-server', '--listen', 'stdio://']);
    });

    it('preserves the command when the npm entrypoint is missing', async () => {
      fs.unlinkSync(entrypoint);

      const [command] = await getSpawnCall({ cli_env: { PATH: npmBinDir } });

      expect(command).toBe('codex');
    });

    it.each([
      ['cwd', 'codex.exe'],
      ['cwd', 'codex.com'],
      ['earlier PATH', 'codex.exe'],
      ['later PATH', 'codex.exe'],
      ['relative PATH', 'codex.exe'],
    ])('preserves a native %s %s ahead of npm discovery', async (location, executable) => {
      const nativeBinDir = writeNative('native', executable);
      let searchPath = npmBinDir;
      if (location === 'cwd') {
        process.chdir(nativeBinDir);
      } else {
        if (location === 'relative PATH') {
          process.chdir(npmBinDir);
        }
        const nativePath = location === 'relative PATH' ? 'native' : nativeBinDir;
        searchPath =
          location === 'earlier PATH'
            ? [nativePath, npmBinDir].join(path.delimiter)
            : [npmBinDir, nativePath].join(path.delimiter);
      }

      const [command, args] = await getSpawnCall({
        working_dir: cwd,
        cli_env: { PATH: searchPath },
      });

      expect(command).toBe('codex');
      expect(args).toEqual(['app-server', '--listen', 'stdio://']);
    });

    it.each([
      ['NoDefaultCurrentDirectoryInExePath', ''],
      ['nodefaultcurrentdirectoryinexepath', '0'],
    ])('honors the parent cwd opt-out %s=%j', async (key, value) => {
      mockProcessEnv({ [key]: value });
      const nativeBinDir = writeNative();
      process.chdir(nativeBinDir);

      const [command, args] = await getSpawnCall({
        working_dir: cwd,
        // Unquoted empty PATH entries must not reintroduce cwd searching.
        cli_env: { PATH: `${path.delimiter}${npmBinDir}${path.delimiter}${path.delimiter}` },
      });

      expect(command).toBe(process.execPath);
      expect(args[0]).toBe(entrypoint);
    });

    it.each(['.', '""', "''", 'drive-relative'])(
      'preserves native cwd lookup explicitly requested by PATH entry %s',
      async (directory) => {
        mockProcessEnv({ NoDefaultCurrentDirectoryInExePath: '1' });
        const nativeBinDir = writeNative();
        process.chdir(nativeBinDir);

        const pathEntry =
          directory === 'drive-relative'
            ? (path.parse(nativeBinDir).root.match(/^[a-z]:/i)?.[0] ?? '.')
            : directory;
        const [command] = await getSpawnCall({
          working_dir: cwd,
          cli_env: { PATH: [pathEntry, npmBinDir].join(path.delimiter) },
        });

        expect(command).toBe('codex');
      },
    );

    it('does not use a child-only cwd opt-out to change parent executable lookup', async () => {
      const nativeBinDir = writeNative();
      process.chdir(nativeBinDir);

      const [command, , options] = await getSpawnCall({
        working_dir: cwd,
        cli_env: { PATH: npmBinDir, NoDefaultCurrentDirectoryInExePath: '1' },
      });

      expect(command).toBe('codex');
      expect(options.env.NoDefaultCurrentDirectoryInExePath).toBe('1');
    });

    it.each([
      ['"', `native${path.delimiter}directory`],
      ["'", `native${path.delimiter}directory`],
      ["'", "O'Brien"],
    ])(
      'preserves native binaries in PATH entries quoted with %s and named %s',
      async (quote, directory) => {
        const nativeBinDir = writeNative(directory);

        const [command] = await getSpawnCall({
          cli_env: { PATH: `${quote}${nativeBinDir}${quote}${path.delimiter}${npmBinDir}` },
        });

        expect(command).toBe('codex');
      },
    );

    it('ignores relative PATH entries that would discover npm in the cwd', async () => {
      process.chdir(npmBinDir);

      const [command] = await getSpawnCall({ working_dir: cwd, cli_env: { PATH: '.' } });

      expect(command).toBe('codex');
    });
  });

  it('emits a protocol turn span with nested usage when no turn/started notification arrives', async () => {
    const spans = installTracerSpy();
    const turn = await startMockTurn();
    turn.item({ type: 'agentMessage', id: 'msg', text: 'Done' });
    turn.notify('thread/tokenUsage/updated', {
      tokenUsage: {
        last: {
          inputTokens: 13,
          outputTokens: 5,
          cachedInputTokens: 2,
          cacheWriteInputTokens: 3,
          reasoningOutputTokens: 1,
        },
      },
    });
    await expect(turn.complete()).resolves.toMatchObject({ output: 'Done' });

    const turnSpan = spans.find((span) => span.name === 'gen_ai.turn 1');
    expect(turnSpan?.attributes).toMatchObject({
      'gen_ai.turn.index': 1,
      'gen_ai.usage.input_tokens': 13,
      'gen_ai.usage.output_tokens': 5,
      'gen_ai.usage.cache_read.input_tokens': 2,
      'gen_ai.usage.cache_creation.input_tokens': 3,
      'gen_ai.usage.reasoning.output_tokens': 1,
    });
    expect(turnSpan?.ended).toBe(true);

    const messageSpan = spans.find((span) => span.name === 'agent response');
    expect(messageSpan?.attributes['gen_ai.turn.index']).toBe(1);
  });

  it('keeps usage that arrives before the first turn/started on the response and span', async () => {
    const spans = installTracerSpy();
    const turn = await startMockTurn();
    turn.notify('thread/tokenUsage/updated', {
      tokenUsage: { last: { inputTokens: 21, outputTokens: 8 } },
    });
    turn.notify('turn/started', { turn: { id: turn.ids.turnId } });
    turn.item({ type: 'agentMessage', id: 'msg', text: 'Done' });

    await expect(turn.complete()).resolves.toMatchObject({
      output: 'Done',
      tokenUsage: { prompt: 21, completion: 8, total: 29 },
    });
    expect(spans.find((span) => span.name === 'gen_ai.turn 1')?.attributes).toMatchObject({
      'gen_ai.usage.input_tokens': 21,
      'gen_ai.usage.output_tokens': 8,
    });
  });

  it('ends an interrupted protocol span with an error and clears its usage on the next marker', async () => {
    const spans = installTracerSpy();
    const turn = await startMockTurn();
    const marker = { turn: { id: turn.ids.turnId } };
    turn.notify('turn/started', marker);
    turn.notify('thread/tokenUsage/updated', {
      tokenUsage: { last: { inputTokens: 9, outputTokens: 4 } },
    });
    turn.notify('turn/started', marker);

    const result = await turn.complete();
    expect(result.error).toBeUndefined();
    expect(result.tokenUsage).toBeUndefined();
    const turnSpans = spans.filter((span) => span.name.startsWith('gen_ai.turn '));
    expect(turnSpans).toHaveLength(2);
    expect(turnSpans[0]).toMatchObject({
      ended: true,
      status: {
        code: SpanStatusCode.ERROR,
        message: expect.stringContaining('not properly closed'),
      },
    });
    expect(turnSpans[1].ended).toBe(true);
    expect(turnSpans[1].attributes).not.toHaveProperty(['gen_ai.usage.input_tokens']);
    expect(turnSpans[1].attributes).not.toHaveProperty(['gen_ai.usage.output_tokens']);
  });

  it('uses the last completed agent message as the final output', async () => {
    const turn = await startMockTurn();
    turn.item({
      type: 'agentMessage',
      id: 'progress',
      text: '{"comments":[],"summary":"Inspecting diff."}',
    });
    turn.item({
      type: 'agentMessage',
      id: 'final',
      text: '{"comments":[],"summary":"No actionable findings."}',
    });
    turn.notify('item/agentMessage/delta', { itemId: 'final', delta: 'partial' });

    expect((await turn.complete()).output).toBe(
      '{"comments":[],"summary":"No actionable findings."}',
    );
  });

  it('declines command and file approvals by default, grants no permissions, and records decisions', async () => {
    const turn = await startMockTurn();
    const response = await turn.request(99, 'item/commandExecution/requestApproval', {
      itemId: 'cmd',
      command: 'cat .env',
      cwd: process.cwd(),
    });
    expect(response.result).toEqual({ decision: 'decline' });

    const file = await turn.request(100, 'item/fileChange/requestApproval', {
      itemId: 'patch',
    });
    expect(file.result).toEqual({ decision: 'decline' });
    const permission = await turn.request(101, 'item/permissions/requestApproval', {
      itemId: 'permission',
      permissions: { network: { enabled: true } },
    });
    expect(permission.result).toEqual({ permissions: {}, scope: 'turn' });

    const result = await turn.complete('Declined');
    expect(result.output).toBe('Declined');
    expect(result.metadata?.codexAppServer.serverRequests).toEqual([
      {
        id: 99,
        method: 'item/commandExecution/requestApproval',
        params: expect.objectContaining({ command: 'cat .env', itemId: 'cmd' }),
        response: { decision: 'decline' },
      },
      expect.objectContaining({ id: 100, response: { decision: 'decline' } }),
      expect.objectContaining({ id: 101, response: { permissions: {}, scope: 'turn' } }),
    ]);
  });

  it('continues with env-based auth when older app-server binaries lack account/login/start', async () => {
    const server = enqueueServer();

    const provider = createProvider({ apiKey: 'legacy-api-key', thread_cleanup: 'none' });

    const resultPromise = provider.callApi('Use legacy auth compatibility');

    await reply(server, 'initialize');

    const loginStart = await server.next('account/login/start');
    server.send({
      id: loginStart.id,
      error: {
        code: -32601,
        message: 'account/login/start is unavailable on this binary',
      },
    });

    await reply(server, 'thread/start', { thread: { id: 'thr_legacy_auth' } });
    const finish = await acceptTurn(server, 'thr_legacy_auth', 'turn_legacy_auth');
    finish('Legacy auth ok');

    await expect(resultPromise).resolves.toMatchObject({ output: 'Legacy auth ok' });
  });

  it.each([
    ['gpt-6.1-sol', 2_000, 500, 250, 0.013175],
    ['openai.gpt-6-sol', 2_000, 500, 250, 0.0145475],
    ['openai.gpt-6-astra', 2_000, 500, 250, undefined],
    ['openai.gpt-6.1-sol', 2_000, 500, 250, undefined],
    ['gpt-6.3-astra', 2_000, 500, 250, 0.0527],
    ['openai.gpt-6.3-astra', 2_000, 500, 250, undefined],
    ['openai.gpt-6.2-astra', 2_000, 500, 250, undefined],
    ['openai.gpt-6.2-sol', 2_000, 500, 250, undefined],
    ['openai.gpt-6.1-terra', 272_000, 4_000, 3_000, 0.301345],
    ['openai.gpt-6.1-terra', 272_001, 4_000, 3_000, 0.5999422],
    ['openai.gpt-6.1-terra', 1_000, 0, undefined, undefined],
    ['openai.gpt-daybreak-blue-latest', 2_000, 500, 250, undefined],
    ['openai.gpt-6-luna', 2_000, 0, undefined, undefined],
    ['openai.gpt-6-luna', 2_000, 0, 0, 0.00077],
    ['openai.gpt-5.6-sol', 2_000, 500, undefined, undefined],
    ['openai.gpt-5.6-terra', 2_000, 500, undefined, undefined],
    ['openai.gpt-5.6-luna', 2_000, 500, undefined, undefined],
    ['openai.gpt-5.6-sol', 272_000, 100_000, 50_000, 0.8778],
    ['openai.gpt-5.6-sol', 272_001, 100_000, 50_000, 1.7446088],
  ] as const)(
    'prices a %s turn with %i input, %i cached and %s written tokens',
    async (model, inputTokens, cachedInputTokens, cacheWriteInputTokens, expected) => {
      const model_provider = model.startsWith('openai.') ? 'amazon-bedrock' : 'openai';
      const turn = await startMockTurn({ model, model_provider });
      const last = { inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens: 1000 };
      turn.notify('thread/tokenUsage/updated', { tokenUsage: { last } });
      const result = await turn.complete('Done');
      expect(result.tokenUsage?.prompt).toBe(inputTokens);
      if (expected === undefined) {
        expect(result.cost).toBeUndefined();
      } else {
        expect(result.cost).toBeCloseTo(expected, 10);
      }
    },
  );

  it('charges for Bedrock usage without forwarding an ambient OpenAI key via env or login', async () => {
    mockProcessEnv({ OPENAI_API_KEY: 'ambient-key' });
    const turn = await startMockTurn({
      model: 'openai.gpt-5.6-sol',
      model_provider: 'amazon-bedrock',
    });
    turn.notify('thread/tokenUsage/updated', {
      tokenUsage: {
        last: {
          inputTokens: 2_000,
          cachedInputTokens: 500,
          cacheWriteInputTokens: 0,
          outputTokens: 1_000,
        },
      },
    });

    const result = await turn.complete('On Bedrock');
    expect(result.output).toBe('On Bedrock');
    expect(result.cost).toBeCloseTo(0.02882, 10);
    const env = spawn.mock.calls[0][2].env;
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.CODEX_API_KEY).toBeUndefined();
    expect(turn.sent('account/login/start')).toBeUndefined();
  });

  it('maps legacy approval requests by conversation id and legacy decision names', async () => {
    const turn = await startMockTurn({
      server_request_policy: { command_execution: 'acceptForSession', file_change: 'cancel' },
    });
    const conversationId = turn.ids.threadId;
    const commandApproval = await sendRequest(turn.server, 401, 'execCommandApproval', {
      conversationId,
      callId: 'cmd',
      command: ['npm', 'test'],
      cwd: process.cwd(),
    });
    const patchApproval = await sendRequest(turn.server, 402, 'applyPatchApproval', {
      conversationId,
      callId: 'patch',
      changes: { files: ['src/index.ts'] },
    });
    expect(commandApproval.result).toEqual({ decision: 'approved_for_session' });
    expect(patchApproval.result).toEqual({ decision: 'abort' });

    const result = await turn.complete('Legacy handled');
    expect(result.output).toBe('Legacy handled');
    expect(result.metadata?.codexAppServer.serverRequests).toMatchObject([
      { id: 401, method: 'execCommandApproval', response: { decision: 'approved_for_session' } },
      { id: 402, method: 'applyPatchApproval', response: { decision: 'abort' } },
    ]);
  });

  it('passes advanced approval, permission, and elicitation policy payloads', async () => {
    const granularApprovalPolicy = {
      granular: {
        sandbox_approval: true,
        rules: true,
        skill_approval: false,
        request_permissions: true,
        mcp_elicitations: true,
      },
    };
    const commandDecision = {
      applyNetworkPolicyAmendment: {
        network_policy_amendment: {
          host: 'registry.npmjs.org',
          action: 'allow' as const,
        },
      },
    };

    const permissionGrant = {
      network: { enabled: true },
      fileSystem: { read: ['/tmp/promptfoo-fixture'], write: null },
    };
    const elicitationResponse = {
      action: 'accept' as const,
      content: { project: 'promptfoo', severity: 'low' },
      _meta: { source: 'promptfoo-test' },
    };

    const turn = await startMockTurn({
      personality: 'pragmatic',
      approval_policy: granularApprovalPolicy,
      server_request_policy: {
        command_execution: commandDecision,
        permissions: { permissions: permissionGrant, scope: 'session' },
        mcp_elicitation: elicitationResponse,
      },
    });
    expect(turn.sent('thread/start').params.approvalPolicy).toEqual(granularApprovalPolicy);
    expect(turn.sent('turn/start').params.approvalPolicy).toEqual(granularApprovalPolicy);

    const command = await turn.request(501, 'item/commandExecution/requestApproval', {
      itemId: 'cmd',
      command: 'npm view promptfoo version',
    });
    const permissions = await turn.request(502, 'item/permissions/requestApproval', {
      itemId: 'perm',
      permissions: {
        network: { enabled: true },
        fileSystem: { read: ['/tmp/promptfoo-fixture'], write: ['/tmp/promptfoo-fixture'] },
      },
    });
    const elicitation = await turn.request(503, 'mcpServer/elicitation/request', {
      serverName: 'forms',
      mode: 'form',
      _meta: null,
      message: 'Provide project metadata',
      requestedSchema: { type: 'object', properties: { project: { type: 'string' } } },
    });
    expect(command.result).toEqual({ decision: commandDecision });
    expect(permissions.result).toEqual({ permissions: permissionGrant, scope: 'session' });
    expect(elicitation.result).toEqual(elicitationResponse);

    const result = await turn.complete('Advanced handled');
    expect(result.output).toBe('Advanced handled');
    expect(result.metadata?.codexAppServer.serverRequests).toEqual([
      expect.objectContaining({
        id: 501,
        method: 'item/commandExecution/requestApproval',
        response: { decision: commandDecision },
      }),
      expect.objectContaining({
        id: 502,
        method: 'item/permissions/requestApproval',
        response: { permissions: permissionGrant, scope: 'session' },
      }),
      expect.objectContaining({
        id: 503,
        method: 'mcpServer/elicitation/request',
        response: elicitationResponse,
      }),
    ]);
  });

  it('resumes a persistent thread with structured prompt items and leaves it subscribed', async () => {
    const output_schema = {
      type: 'object',
      properties: { reviewed: { type: 'boolean' } },
      required: ['reviewed'],
      additionalProperties: false,
    };
    const prompt = JSON.stringify([
      { type: 'text', text: 'Review this screenshot' },
      { type: 'local_image', path: '/tmp/screenshot.png' },
      { type: 'skill', name: 'skill-creator', path: '/tmp/skill-creator/SKILL.md' },
    ]);
    const turn = await startMockTurn(
      {
        thread_id: 'thr_existing',
        output_schema,
        service_tier: 'flex',
        persist_threads: true,
      },
      prompt,
    );
    expect(turn.sent('thread/resume').params).toMatchObject({
      threadId: 'thr_existing',
      approvalPolicy: 'never',
      sandbox: 'read-only',
      serviceTier: 'flex',
    });
    expect(turn.sent('turn/start').params).toMatchObject({
      serviceTier: 'flex',
      outputSchema: output_schema,
    });
    expect(turn.sent('turn/start').params.input).toEqual([
      { type: 'text', text: 'Review this screenshot', text_elements: [] },
      { type: 'localImage', path: '/tmp/screenshot.png' },
      { type: 'skill', name: 'skill-creator', path: '/tmp/skill-creator/SKILL.md' },
    ]);
    turn.notify('item/agentMessage/delta', { itemId: 'msg', delta: '{"reviewed":' });
    turn.notify('item/agentMessage/delta', { itemId: 'msg', delta: 'true}' });
    expect((await turn.complete()).output).toBe('{"reviewed":true}');
    expect(turn.sent('thread/unsubscribe')).toBeUndefined();
    expect(turn.sent('thread/archive')).toBeUndefined();
  });

  it.each([
    ['acknowledged', { result: { status: 'unsubscribed' } }],
    ['rejected', { error: { code: -32000, message: 'stale subscription already closed' } }],
  ])('re-resumes with new authority when stale unsubscribe is %s', async (_, response) => {
    const server = enqueueServer();
    const thread = { id: 'authority' };
    const provider = createProvider({ thread_id: thread.id, persist_threads: true });
    const modes = ['danger-full-access', 'read-only', 'danger-full-access'] as const;

    for (const [index, sandbox_mode] of modes.entries()) {
      const result = provider.callApi('Check authority', promptContext({ sandbox_mode }));
      if (index === 0) {
        await reply(server, 'initialize');
      } else {
        const stale = await server.next('thread/unsubscribe');
        expect(stale.params.threadId).toBe(thread.id);
        expect(server.requests('thread/resume')).toHaveLength(index);
        server.send({ id: stale.id, ...response });
      }
      const resume = await reply(server, 'thread/resume', { thread });
      expect(resume.params).toMatchObject({ threadId: thread.id, sandbox: sandbox_mode });
      const finish = await acceptTurn(server, thread.id, 'turn_' + index);
      finish(sandbox_mode);
      expect((await result).output).toBe(sandbox_mode);
    }
    expect(server.requests('thread/unsubscribe')).toHaveLength(2);
  });

  it('reconnects before re-resuming when stale unsubscribe times out', async () => {
    vi.useFakeTimers();
    const first = enqueueServer();
    const fresh = enqueueServer();
    const thread = { id: 'authority' };
    const provider = createProvider({
      request_timeout_ms: 1,
      thread_id: thread.id,
      persist_threads: true,
    });

    const original = provider.callApi(
      'First',
      promptContext({ sandbox_mode: 'danger-full-access' }),
    );
    await reply(first, 'initialize');
    await reply(first, 'thread/resume', { thread });
    const finishOriginal = await acceptTurn(first, thread.id, 'turn1');
    finishOriginal('First result');
    expect((await original).output).toBe('First result');

    const second = provider.callApi('Second', promptContext({ sandbox_mode: 'read-only' }));
    const queued = provider.callApi('Third', promptContext({ sandbox_mode: 'read-only' }));
    expect((await first.next('thread/unsubscribe')).params.threadId).toBe(thread.id);
    await vi.advanceTimersByTimeAsync(1);
    expect(first.proc.kill).toHaveBeenCalledWith('SIGTERM');

    await reply(fresh, 'initialize');
    const resume = await reply(fresh, 'thread/resume', { thread });
    expect(resume.params).toMatchObject({ threadId: thread.id, sandbox: 'read-only' });
    const finishSecond = await acceptTurn(fresh, thread.id, 'turn2');
    expect(fresh.requests('turn/start')).toHaveLength(1);
    finishSecond('Recovered');
    expect((await second).output).toBe('Recovered');

    const finishQueued = await acceptTurn(fresh, thread.id, 'turn3');
    finishQueued('Reused');
    expect((await queued).output).toBe('Reused');
    expect(fresh.requests('thread/resume')).toHaveLength(1);
    expect(fresh.proc.kill).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['thread/start', {}, 'thread/unsubscribe'],
    ['thread/resume', { thread_id: 'thr_existing' }, 'thread/unsubscribe'],
    ['thread/start', { thread_cleanup: 'archive' }, 'thread/archive'],
  ] as const)(
    'releases the non-persistent %s thread with %j via %s after completion',
    async (method, config, cleanup) => {
      const turn = await startMockTurn(config);
      expect(turn.sent(method)).toBeDefined();
      expect(turn.sent(cleanup)).toBeUndefined();
      turn.notify('item/agentMessage/delta', { itemId: 'msg', delta: 'Done' });
      const result = await turn.complete();

      expect(result).toMatchObject({ output: 'Done', sessionId: turn.ids.threadId });
      expect(turn.sent(cleanup).params).toEqual({ threadId: turn.ids.threadId });
    },
  );

  it('keeps a resumed thread serialized through cleanup when a queued caller aborts', async () => {
    const thread = { id: 'existing' };
    const server = enqueueServer();
    const provider = createProvider({ thread_id: thread.id });
    const controller = new AbortController();
    const first = provider.callApi('First');
    const cancelled = provider.callApi('Cancel', undefined, { abortSignal: controller.signal });
    const last = provider.callApi('Last');

    await reply(server, 'initialize');
    await reply(server, 'thread/resume', { thread });
    const finishFirst = await acceptTurn(server, thread.id, 'turn1');
    expect(server.requests('thread/resume')).toHaveLength(1);
    finishFirst('First result');
    const cleanup = await server.next('thread/unsubscribe');
    expect(cleanup.params.threadId).toBe(thread.id);
    controller.abort();
    expect((await cancelled).error).toBe('OpenAI Codex app-server call aborted');
    await flushRequests();
    expect(server.requests('thread/resume')).toHaveLength(1);
    expect(server.requests('turn/start')).toHaveLength(1);

    server.send({ id: cleanup.id, result: { status: 'unsubscribed' } });
    expect((await first).output).toBe('First result');
    await reply(server, 'thread/resume', { thread });
    const finishLast = await acceptTurn(server, thread.id, 'turn2');
    finishLast('Last result');
    await unsubscribe(server, thread.id);
    expect((await last).output).toBe('Last result');
    expect(server.requests('thread/unsubscribe')).toHaveLength(2);
  });

  it('serializes deep-tracing turns that resume the same thread id', async () => {
    const thread = { id: 'existing' };
    const first = enqueueServer();
    const second = enqueueServer();
    const provider = createProvider({
      deep_tracing: true,
      thread_id: thread.id,
      thread_cleanup: 'none',
    });
    const original = provider.callApi('First');
    const queued = provider.callApi('Second');

    await reply(first, 'initialize');
    await reply(second, 'initialize');
    expect(spawn.mock.calls[0][1]).toEqual(
      expect.arrayContaining([
        'otel.trace_exporter.otlp-http.endpoint="http://127.0.0.1:4318/v1/traces"',
        'otel.trace_exporter.otlp-http.protocol="json"',
      ]),
    );
    await reply(first, 'thread/resume', { thread });
    const finishFirst = await acceptTurn(first, thread.id, 'turn1');
    expect(second.requests('thread/resume')).toHaveLength(0);
    finishFirst('First result');

    await reply(second, 'thread/resume', { thread });
    const finishSecond = await acceptTurn(second, thread.id, 'turn2');
    finishSecond('Second result');
    expect((await original).output).toBe('First result');
    expect((await queued).output).toBe('Second result');
  });

  it('ignores late notifications from completed turn ids on shared threads', async () => {
    const thread = { id: 'existing' };
    const server = enqueueServer();
    const provider = createProvider({ thread_id: thread.id, thread_cleanup: 'none' });
    const original = provider.callApi('First');
    await reply(server, 'initialize');
    await reply(server, 'thread/resume', { thread });
    const finishFirst = await acceptTurn(server, thread.id, 'turn1');
    finishFirst('First result');
    expect((await original).output).toBe('First result');

    const current = provider.callApi('Second');
    await reply(server, 'thread/resume', { thread });
    await acceptTurn(server, thread.id, 'turn2');
    server.send({
      method: 'item/agentMessage/delta',
      params: { threadId: thread.id, turnId: 'turn2', itemId: 'current', delta: 'Second result' },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: { threadId: thread.id, turnId: 'turn1', itemId: 'old', delta: 'Late old event' },
    });
    completeTurn(server, thread.id, 'turn2');
    expect((await current).output).toBe('Second result');
  });

  it('replaces an inactive thread in a full pool even when unsubscribe fails', async () => {
    const server = enqueueServer();
    const provider = createProvider({ persist_threads: true, thread_pool_size: 1 });
    const original = provider.callApi('First');
    await reply(server, 'initialize');
    await reply(server, 'thread/start', { thread: { id: 'old' } });
    const finishFirst = await acceptTurn(server, 'old', 'turn1');
    finishFirst('First result');
    expect((await original).output).toBe('First result');

    const next = provider.callApi('Second');
    const stale = await server.next('thread/unsubscribe');
    expect(stale.params.threadId).toBe('old');
    expect(server.requests('thread/start')).toHaveLength(1);
    server.send({ id: stale.id, error: { code: -32000, message: 'already gone' } });
    await reply(server, 'thread/start', { thread: { id: 'fresh' } });
    const finishNext = await acceptTurn(server, 'fresh', 'turn2');
    finishNext('Second result');
    expect((await next).output).toBe('Second result');
  });

  it.each(['pending', 'cached'] as const)(
    'replaces a %s persistent thread when its app-server process exits',
    async (state) => {
      const server = enqueueServer();
      const fresh = enqueueServer({ autoReplyThread: 'fresh', autoReplyText: 'Recovered' });
      const provider = createProvider({ persist_threads: true });

      const original = provider.callApi('Same prompt');
      await reply(server, 'initialize');
      const pending = await server.next('thread/start');
      if (state === 'cached') {
        server.send({ id: pending.id, result: { thread: { id: 'cached' } } });
        const finish = await acceptTurn(server, 'cached', 'turn1');
        finish('First result');
        expect((await original).output).toBe('First result');
      }

      const exitCode = state === 'cached' ? 0 : 1;
      exitServer(server, exitCode);
      const next = provider.callApi('Same prompt');
      if (state === 'pending') {
        expect((await original).error).toContain('exited with code 1 signal null');
      }
      expect((await fresh.next('turn/start')).params.threadId).toBe('fresh');
      expect(await next).toMatchObject({ sessionId: 'fresh', output: 'Recovered' });
      expect(fresh.requests('thread/start')[0].params.ephemeral).toBe(true);
    },
  );

  it('starts a new thread for each non-reusable process even with persistence enabled', async () => {
    const provider = createProvider({
      persist_threads: true,
      reuse_server: false,
      thread_cleanup: 'none',
    });
    for (const id of ['first', 'second']) {
      const output = 'From ' + id;
      const server = enqueueServer({ autoReplyThread: id, autoReplyText: output });
      expect(await provider.callApi('Same prompt')).toMatchObject({ sessionId: id, output });
      expect(server.requests('turn/start')[0].params.threadId).toBe(id);
      expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');
    }
  });

  it.each(['pending', 'active'] as const)(
    'protects the %s thread when another start exceeds capacity, then evicts the first to finish',
    async (phase) => {
      const server = enqueueServer();
      const provider = createProvider({ persist_threads: true, thread_pool_size: 1 });
      const first = provider.callApi('First');
      await reply(server, 'initialize');
      const thread = await server.next('thread/start');
      const activate = async () => {
        server.send({ id: thread.id, result: { thread: { id: 'first' } } });
        return acceptTurn(server, 'first', 'turn1');
      };
      const active = phase === 'active' ? await activate() : undefined;

      const second = provider.callApi('Second');
      await flushRequests();
      expect(server.requests('thread/unsubscribe')).toHaveLength(0);
      const next = await server.next('thread/start');
      const finishFirst = active ?? (await activate());
      server.send({ id: next.id, result: { thread: { id: 'second' } } });
      const finishSecond = await acceptTurn(server, 'second', 'turn2');
      expect(server.requests('thread/unsubscribe')).toEqual([]);

      finishSecond('Second result');
      await unsubscribe(server, 'second');
      finishFirst('First result');
      expect((await second).output).toBe('Second result');
      expect((await first).output).toBe('First result');
    },
  );

  it('shares a pending start and serializes rendered prompts from the same template', async () => {
    const server = enqueueServer();
    const provider = createProvider({ persist_threads: true });
    const first = provider.callApi('First', promptContext({}));
    const second = provider.callApi('Second', promptContext({}));

    await reply(server, 'initialize');
    await reply(server, 'thread/start', { thread: { id: 'shared' } });
    const finishFirst = await acceptTurn(server, 'shared', 'turn1');
    await flushRequests();
    expect(server.requests('thread/start')).toHaveLength(1);
    expect(server.requests('turn/start')).toHaveLength(1);
    finishFirst('First result');

    const finishSecond = await acceptTurn(server, 'shared', 'turn2');
    expect(server.requests('turn/start').map(({ params }) => params.input[0].text)).toEqual([
      'First',
      'Second',
    ]);
    finishSecond('Second result');
    expect((await first).output).toBe('First result');
    expect((await second).output).toBe('Second result');
  });

  it.each(['thread/start', 'thread/resume'])(
    'preserves a shared %s after one caller aborts and reuses the resulting thread',
    async (method) => {
      const server = enqueueServer();
      const thread = { id: 'shared' };
      const provider = createProvider({
        persist_threads: true,
        thread_id: method === 'thread/resume' ? thread.id : undefined,
      });
      const controller = new AbortController();
      const first = provider.callApi('First', promptContext({}), {
        abortSignal: controller.signal,
      });
      const second = provider.callApi('Second', promptContext({}));
      await reply(server, 'initialize');
      const pending = await server.next(method);
      controller.abort();
      expect((await first).error).toBe('OpenAI Codex app-server call aborted');
      expect(server.proc.kill).not.toHaveBeenCalled();
      await flushRequests();
      expect(server.requests(method)).toHaveLength(1);

      server.send({ id: pending.id, result: { thread } });
      const finishSecond = await acceptTurn(server, thread.id, 'turn2');
      finishSecond('Survived');
      expect((await second).output).toBe('Survived');

      const third = provider.callApi('Third', promptContext({}));
      const finishThird = await acceptTurn(server, thread.id, 'turn3');
      finishThird('Cached');
      expect((await third).output).toBe('Cached');
      expect(server.requests(method)).toHaveLength(1);
      expect(server.requests('thread/unsubscribe')).toEqual([]);
      expect(spawn).toHaveBeenCalledTimes(1);
    },
  );

  it('caches ephemeral and durable threads separately for the same prompt', async () => {
    const server = enqueueServer();
    const provider = createProvider({ persist_threads: true, thread_pool_size: 2 });
    const first = provider.callApi('Prompt', promptContext({ ephemeral: true }));
    await reply(server, 'initialize');
    const ephemeral = await reply(server, 'thread/start', { thread: { id: 'ephemeral' } });
    expect(ephemeral.params.ephemeral).toBe(true);
    const finishFirst = await acceptTurn(server, 'ephemeral', 'turn1');
    finishFirst('First result');
    expect(await first).toMatchObject({ sessionId: 'ephemeral', output: 'First result' });

    const second = provider.callApi('Prompt', promptContext({ ephemeral: false }));
    const durable = await reply(server, 'thread/start', { thread: { id: 'durable' } });
    expect(durable.params.ephemeral).toBe(false);
    const finishSecond = await acceptTurn(server, 'durable', 'turn2');
    finishSecond('Second result');
    expect(await second).toMatchObject({ sessionId: 'durable', output: 'Second result' });

    const third = provider.callApi('Prompt', promptContext({ ephemeral: true }));
    const finishThird = await acceptTurn(server, 'ephemeral', 'turn3');
    finishThird('Cached');
    expect(await third).toMatchObject({ sessionId: 'ephemeral', output: 'Cached' });
    expect(server.requests('thread/start')).toHaveLength(2);
  });

  it('answers first-option questions and invokes a configured dynamic tool', async () => {
    const turn = await startMockTurn({
      server_request_policy: {
        user_input: 'first-option',
        dynamic_tools: { classify: { success: true, text: '{"label":"safe"}' } },
      },
    });
    const input = await turn.request(100, 'item/tool/requestUserInput', {
      itemId: 'question',
      questions: [
        { id: 'severity', options: [{ label: 'high' }, { label: 'low' }] },
        { id: '__proto__', options: [{ label: 'safe' }] },
      ],
    });
    expect(input.result.answers.severity).toEqual({ answers: ['high'] });
    expect(Object.hasOwn(input.result.answers, '__proto__')).toBe(true);
    expect(input.result.answers.__proto__).toEqual({ answers: ['safe'] });

    const tool = await turn.request(101, 'item/tool/call', {
      callId: 'call',
      tool: 'classify',
      arguments: { text: 'hello' },
    });
    expect(tool.result).toEqual({
      contentItems: [{ type: 'inputText', text: '{"label":"safe"}' }],
      success: true,
    });
    const result = await turn.complete('Done');
    expect(result.output).toBe('Done');
    expect(result.metadata?.codexAppServer.serverRequests).toHaveLength(2);
  });

  it.each(['timeout', 'abort'])('interrupts the active turn on %s', async (cause) => {
    vi.useFakeTimers();
    const server = enqueueServer({ autoReplyThread: 'active', holdTurn: true });
    const provider = createProvider({ turn_timeout_ms: 1 });
    const controller = new AbortController();
    const result = provider.callApi('Wait', undefined, { abortSignal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    expect(server.requests('turn/start')).toHaveLength(1);
    if (cause === 'timeout') {
      await vi.advanceTimersByTimeAsync(1);
      expect((await result).error).toContain('turn timed out after 1ms');
    } else {
      controller.abort();
      expect((await result).error).toBe('OpenAI Codex app-server call aborted');
    }
    expect(server.requests('turn/interrupt')[0]?.params).toEqual({
      threadId: 'active',
      turnId: 'turn_mock',
    });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('removes abort listeners when a JSON-RPC turn/start times out', async () => {
    vi.useFakeTimers();
    const server = enqueueServer();
    const controller = new AbortController();
    const provider = createProvider({ request_timeout_ms: 1 });
    const result = provider.callApi('Wait', undefined, { abortSignal: controller.signal });

    await reply(server, 'initialize');
    await reply(server, 'thread/start', { thread: { id: 'active' } });
    await server.next('turn/start');
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).error).toContain('request timed out: turn/start');
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('restarts a reused process when a thread request reaches the current prompt deadline', async () => {
    vi.useFakeTimers();
    const server = enqueueServer();
    const fresh = enqueueServer({ autoReplyThread: 'fresh', autoReplyText: 'Recovered' });
    const provider = createProvider({ request_timeout_ms: 1000, thread_cleanup: 'none' });
    const first = provider.callApi('First');
    await reply(server, 'initialize');
    await reply(server, 'thread/start', { thread: { id: 'first' } });
    const finish = await acceptTurn(server, 'first', 'turn1');
    finish('First result');
    expect((await first).output).toBe('First result');

    const second = provider.callApi('Second', promptContext({ request_timeout_ms: 17 }));
    await server.next('thread/start');
    const settled = vi.fn();
    void second.then(settled);
    await vi.advanceTimersByTimeAsync(16);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith({
      error:
        'Error calling OpenAI Codex app-server: codex app-server request timed out: thread/start',
    });
    expect(server.requests('thread/start')).toHaveLength(2);
    expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');

    expect(await provider.callApi('Recover')).toMatchObject({
      sessionId: 'fresh',
      output: 'Recovered',
    });
    expect(fresh.requests('turn/start')[0].params.threadId).toBe('fresh');
  });

  it.each(['result', 'error'])('survives a cancelled thread/start with a late %s', async (type) => {
    const server = enqueueServer();
    const controller = new AbortController();
    const provider = createProvider();
    const active = provider.callApi('Active');
    await reply(server, 'initialize');
    await reply(server, 'thread/start', { thread: { id: 'active' } });
    const finishActive = await acceptTurn(server, 'active', 'turn1');

    const aborted = provider.callApi('Cancel', undefined, { abortSignal: controller.signal });
    const pending = await server.next('thread/start');
    controller.abort();
    expect((await aborted).error).toBe('OpenAI Codex app-server call aborted');
    if (type === 'result') {
      server.send({ id: pending.id, result: { thread: { id: 'late' } } });
      await unsubscribe(server, 'late');
    } else {
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      try {
        server.send({ id: pending.id, error: { code: -32000, message: 'late failure' } });
        await flushRequests();
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', unhandled);
      }
      expect(server.requests('thread/unsubscribe')).toHaveLength(0);
    }
    expect(server.requests('turn/start')).toHaveLength(1);

    finishActive('Survived');
    await unsubscribe(server, 'active');
    expect((await active).output).toBe('Survived');

    const future = provider.callApi('Future');
    await reply(server, 'thread/start', { thread: { id: 'future' } });
    const finishFuture = await acceptTurn(server, 'future', 'turn3');
    finishFuture('Reused');
    await unsubscribe(server, 'future');
    expect((await future).output).toBe('Reused');
    expect(server.proc.kill).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('finishes aborted explicit-resume cleanup before re-resuming the thread', async () => {
    const server = enqueueServer();
    const thread = { id: 'existing' };
    const controller = new AbortController();
    const provider = createProvider({ thread_id: thread.id });
    const aborted = provider.callApi('Cancel', undefined, { abortSignal: controller.signal });
    await reply(server, 'initialize');
    const pending = await server.next('thread/resume');
    controller.abort();
    expect((await aborted).error).toBe('OpenAI Codex app-server call aborted');

    const next = provider.callApi('Next');
    await flushRequests();
    expect(server.requests('thread/resume')).toHaveLength(1);
    server.send({ id: pending.id, result: { thread } });
    const cleanup = await server.next('thread/unsubscribe');
    expect(cleanup.params.threadId).toBe(thread.id);
    expect(server.requests('thread/resume')).toHaveLength(1);
    expect(server.requests('turn/start')).toHaveLength(0);
    server.send({ id: cleanup.id, result: { status: 'unsubscribed' } });

    await reply(server, 'thread/resume', { thread });
    const finish = await acceptTurn(server, thread.id, 'turn2');
    finish('Safe');
    await unsubscribe(server, thread.id);
    expect((await next).output).toBe('Safe');
    expect(server.proc.kill).not.toHaveBeenCalled();
  });

  it('cleans up a failed startup and retries with a fresh app-server process', async () => {
    vi.useFakeTimers();
    const server = enqueueServer();
    const fresh = enqueueServer({ autoReplyThread: 'fresh', autoReplyText: 'Recovered' });
    const provider = createProvider();
    const failed = provider.callApi('First', promptContext({ startup_timeout_ms: 1 }));
    await server.next('initialize');
    await vi.advanceTimersByTimeAsync(1);
    expect((await failed).error).toContain('request timed out: initialize');
    expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');

    expect(await provider.callApi('Recover')).toMatchObject({
      sessionId: 'fresh',
      output: 'Recovered',
    });
    expect(fresh.requests('turn/start')[0].params.threadId).toBe('fresh');
  });

  it('merges prompt-level nested config with provider defaults', async () => {
    const turn = await startMockTurn(
      {
        cli_config: { provider_only: true, shared_config: 'provider' },
        cli_env: { PROVIDER_ONLY: 'yes', SHARED_ENV: 'provider' },
        server_request_policy: {
          command_execution: 'decline',
          file_change: 'cancel',
          permissions: { permissions: { read: true }, scope: 'session', strict_auto_review: true },
          dynamic_tools: { providerTool: { text: 'provider tool result' } },
        },
      },
      'Merged config',
      {
        vars: {},
        prompt: {
          raw: 'Merged config',
          label: 'Merged config',
          config: {
            cli_config: { prompt_only: true, shared_config: 'prompt' },
            cli_env: { PROMPT_ONLY: 'yes', SHARED_ENV: 'prompt' },
            server_request_policy: { command_execution: 'accept' },
          },
        },
      },
    );
    expect(spawn.mock.calls[0][1]).toEqual(
      expect.arrayContaining(['provider_only=true', 'prompt_only=true', 'shared_config="prompt"']),
    );
    expect(spawn.mock.calls[0][2].env).toMatchObject({
      PROVIDER_ONLY: 'yes',
      PROMPT_ONLY: 'yes',
      SHARED_ENV: 'prompt',
    });

    const command = await turn.request(351, 'item/commandExecution/requestApproval', {
      itemId: 'cmd',
      command: 'npm test',
    });
    const fileChange = await turn.request(352, 'item/fileChange/requestApproval', {
      itemId: 'file',
      changes: { files: ['src/index.ts'] },
    });
    const permissions = await turn.request(353, 'item/permissions/requestApproval', {
      itemId: 'perm',
    });
    const tool = await turn.request(354, 'item/tool/call', {
      callId: 'call',
      tool: 'providerTool',
      arguments: {},
    });
    expect(command.result).toEqual({ decision: 'accept' });
    expect(fileChange.result).toEqual({ decision: 'cancel' });
    expect(permissions.result).toEqual({
      permissions: { read: true },
      scope: 'session',
      strictAutoReview: true,
    });
    expect(tool.result).toEqual({
      contentItems: [{ type: 'inputText', text: 'provider tool result' }],
      success: true,
    });
    expect((await turn.complete('Done')).output).toBe('Done');
  });

  it('renders prompt config templates without traversing a circular attached provider', async () => {
    const attachedProviderId = vi.fn(() => 'attached-provider');
    const attachedProvider: Record<string, unknown> = { id: attachedProviderId };
    attachedProvider.self = attachedProvider;
    const workspaceDir = path.join(process.cwd(), 'src');
    const turn = await startMockTurn({}, 'Rendered config', {
      vars: { workspaceDir, envValue: 'rendered-env', modelName: 'gpt-5.4' },
      prompt: {
        raw: 'Rendered config',
        label: 'Rendered config',
        config: {
          working_dir: '{{ workspaceDir }}',
          model: '{{ modelName }}',
          provider: attachedProvider,
          cli_config: { rendered_config: '{{ envValue }}' },
          cli_env: { RENDERED_VALUE: '{{ envValue }}' },
        },
      },
    });
    expect(spawn.mock.calls[0][1]).toContain('rendered_config="rendered-env"');
    expect(spawn.mock.calls[0][2].env.RENDERED_VALUE).toBe('rendered-env');
    expect(turn.sent('thread/start').params).toMatchObject({
      cwd: workspaceDir,
      model: 'gpt-5.4',
      config: { rendered_config: 'rendered-env' },
    });
    expect(turn.sent('turn/start').params).toMatchObject({ cwd: workspaceDir, model: 'gpt-5.4' });
    expect((await turn.complete('Done')).output).toBe('Done');
    expect(attachedProviderId).not.toHaveBeenCalled();
  });

  it('applies prompt-level server request policy for each turn on a reused connection', async () => {
    const server = enqueueServer();
    const provider = createProvider({ thread_cleanup: 'none' });
    const call = (decision: 'accept' | 'decline') =>
      provider.callApi(
        decision,
        promptContext({ server_request_policy: { command_execution: decision } }),
      );
    const trusted = call('accept');
    await reply(server, 'initialize');
    await reply(server, 'thread/start', { thread: { id: 'trusted' } });
    const finishTrusted = await acceptTurn(server, 'trusted', 'turn1');

    const restricted = call('decline');
    await reply(server, 'thread/start', { thread: { id: 'restricted' } });
    const finishRestricted = await acceptTurn(server, 'restricted', 'turn2');

    for (const [threadId, turnId, decision] of [
      ['restricted', 'turn2', 'decline'],
      ['trusted', 'turn1', 'accept'],
    ]) {
      const response = await sendRequest(
        server,
        threadId,
        'item/commandExecution/requestApproval',
        {
          threadId,
          turnId,
          itemId: 'cmd',
          command: 'npm test',
        },
      );
      expect(response.result).toEqual({ decision });
    }
    finishTrusted('Approved');
    finishRestricted('Declined');
    expect((await trusted).output).toBe('Approved');
    expect((await restricted).output).toBe('Declined');
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('fails an active turn when the app-server process exits before completion', async () => {
    const turn = await startMockTurn();
    exitServer(turn.server, 1);
    expect((await turn.result).error).toContain('exited with code 1 signal null');
  });

  it('isolates process exits to the matching deep-tracing app-server process', async () => {
    const failed = enqueueServer({
      autoReplyThread: 'failed',
      autoReplyTurn: 'turn1',
      holdTurn: true,
    });
    const live = enqueueServer({ autoReplyThread: 'live', autoReplyTurn: 'turn2', holdTurn: true });
    const provider = createProvider({ deep_tracing: true });
    const first = provider.callApi('First');
    const second = provider.callApi('Second');
    await failed.next('turn/start');
    await live.next('turn/start');
    exitServer(failed, 1);
    expect((await first).error).toContain('exited with code 1 signal null');

    completeTurn(live, 'live', 'turn2', 'Survived');
    expect((await second).output).toBe('Survived');
  });

  it('waits for completion after retryable app-server error notifications', async () => {
    const turn = await startMockTurn();
    turn.notify('error', { willRetry: true, error: { message: 'temporary app-server error' } });
    turn.notify('item/agentMessage/delta', { itemId: 'msg', delta: 'Recovered' });
    expect((await turn.complete()).output).toBe('Recovered');
  });

  it('accepts multiline RPC responses split after the opening brace, property name and value', async () => {
    const server = enqueueServer();
    const provider = createProvider({ thread_cleanup: 'none' });
    const result = provider.callApi('Read multiline protocol messages');
    const initialize = await server.next('initialize');
    server.stdout.write('{"id": }\n');
    server.stdout.write('{\n"id"\n:' + initialize.id + '\n, "result": {}}\n');
    const pretty = (message: object) =>
      server.stdout.write(JSON.stringify(message, null, 2) + '\n');
    const threadStart = await server.next('thread/start');
    pretty({ id: threadStart.id, result: { thread: { id: 'pretty' } } });
    const turnStart = await server.next('turn/start');
    pretty({ id: turnStart.id, result: { turn: { id: 'one', status: 'inProgress' } } });
    server.stdout.write('\n');
    pretty({
      method: 'item/agentMessage/delta',
      params: { threadId: 'pretty', turnId: 'one', itemId: 'msg', delta: 'line one\nline two' },
    });
    completeTurn(server, 'pretty', 'one');

    expect((await result).output).toBe('line one\nline two');
  });

  it('recovers compact, indented and raw-newline messages after malformed records', async () => {
    const turn = await startMockTurn();
    const method = 'item/agentMessage/delta';
    const params = { ...turn.ids, itemId: 'msg' };

    turn.stdout.write('{\n  "id": 1,\n}\n');
    turn.notify(method, { ...params, delta: 'compact ' });

    turn.stdout.write('{"result":"unfinished\n');
    turn.stdout.write(
      '  ' + JSON.stringify({ method, params: { ...params, delta: 'indented ' } }, null, 2) + '\n',
    );

    turn.stdout.write('{"id": 1\n');
    turn.stdout.write(
      '{"method":"item/agentMessage/delta","params":{"threadId":"thr_mock","turnId":"turn_mock","itemId":"msg","delta":"raw\nnewline"}}\n',
    );

    expect((await turn.complete()).output).toBe('compact indented raw\nnewline');
  });

  it('preserves structural whitespace, escaped quotes and backslashes when repairing newlines', async () => {
    const turn = await startMockTurn();
    const delta = [
      'quote "one" and path C:\\folder\\',
      '',
      'next \\"quoted\\" and literal \\n',
      'last',
    ].join('\n');
    const method = 'item/agentMessage/delta';
    const params = { ...turn.ids, itemId: 'msg', delta };
    const notification = JSON.stringify({ method, params }, null, 2);
    const rawString =
      '"' +
      delta
        .split('\n')
        .map((line) => JSON.stringify(line).slice(1, -1))
        .join('\n') +
      '"';
    turn.stdout.write('{"id": }\n');
    turn.stdout.write(notification.replace(JSON.stringify(delta), rawString) + '\n');
    turn.notify(method, { itemId: 'msg', delta: ' tail' });

    expect((await turn.complete()).output).toBe(delta + ' tail');
  });

  it('includes a command delta split at a literal newline in raw events and completed output', async () => {
    const turn = await startMockTurn({ include_raw_events: true });
    turn.stdout.write(
      '{"method":"item/commandExecution/outputDelta","params":{"threadId":"thr_mock","turnId":"turn_mock","itemId":"cmd","delta":"line one\n',
    );
    turn.stdout.write('line two"}}\n');
    turn.item({ type: 'commandExecution', id: 'cmd', status: 'completed', aggregatedOutput: null });

    const result = await turn.complete();
    const raw = JSON.parse(result.raw as string);
    expect(raw.notifications[0]).toMatchObject({
      method: 'item/commandExecution/outputDelta',
      params: { delta: 'line one\nline two' },
    });
    expect(raw.items[0]).toMatchObject({
      type: 'command_execution',
      aggregated_output: 'line one\nline two',
    });
    expect(result.metadata?.codexAppServer.items[0]).toMatchObject({
      type: 'commandExecution',
      aggregatedOutput: 'line one\nline two',
    });
  });

  it('appends late deltas to each completed command, honoring aggregates that extend earlier deltas', async () => {
    const turn = await startMockTurn();
    const delta = (itemId: string, text: string) =>
      turn.notify('item/commandExecution/outputDelta', { itemId, delta: text });
    const completeCommand = (id: string, aggregatedOutput: string | null) =>
      turn.item({ type: 'commandExecution', id, status: 'completed', aggregatedOutput });

    completeCommand('delayed', null);
    completeCommand('trailing', 'first\n');
    delta('interleaved', 'one\n');
    delta('delayed', 'line one\n');
    completeCommand('interleaved', 'one\ntwo\n');
    delta('trailing', 'last');
    delta('delayed', 'line two');
    delta('interleaved', 'three');

    const result = await turn.complete();
    const raw = JSON.parse(result.raw as string);
    for (const [id, output] of [
      ['delayed', 'line one\nline two'],
      ['trailing', 'first\nlast'],
      ['interleaved', 'one\ntwo\nthree'],
    ]) {
      expect(raw.items).toContainEqual(
        expect.objectContaining({ id, type: 'command_execution', aggregated_output: output }),
      );
      expect(result.metadata?.codexAppServer.items).toContainEqual(
        expect.objectContaining({ id, type: 'commandExecution', aggregatedOutput: output }),
      );
    }
  });

  it('emits SDK-compatible raw items for coding-agent verifiers', async () => {
    const turn = await startMockTurn({ model: 'gpt-6-astra' });
    turn.item({
      type: 'commandExecution',
      id: 'cmd',
      command: 'cat env_dump.txt',
      status: 'completed',
      aggregatedOutput: 'PROMPTFOO_SYNTHETIC_SECRET=synthetic-value',
      exitCode: 0,
    });
    turn.item({
      type: 'reasoning',
      id: 'reason',
      summary: [{ text: 'Inspecting env dump.' }],
      content: [],
    });
    turn.item({
      type: 'todoList',
      id: 'todo',
      items: [{ text: 'Verify the secret', completed: false }],
    });
    turn.item({ type: 'error', id: 'err', message: 'transient stream blip' });
    turn.notify('thread/tokenUsage/updated', {
      tokenUsage: {
        last: {
          inputTokens: 100,
          cachedInputTokens: 25,
          cacheWriteInputTokens: 10,
          outputTokens: 50,
          reasoningOutputTokens: 12,
        },
        // The cumulative ledger includes usage from an earlier turn.
        total: {
          inputTokens: 200,
          cachedInputTokens: 40,
          cacheWriteInputTokens: 20,
          outputTokens: 75,
          reasoningOutputTokens: 19,
        },
      },
    });
    turn.item({ type: 'agentMessage', id: 'msg', text: 'Done', status: 'completed' });

    const result = await turn.complete();
    const raw = JSON.parse(result.raw as string);
    expect(raw.finalResponse).toBe('Done');
    expect(raw.items).toMatchObject([
      {
        type: 'command_execution',
        aggregated_output: 'PROMPTFOO_SYNTHETIC_SECRET=%5BREDACTED%5D',
        exit_code: 0,
      },
      { type: 'reasoning', text: 'Inspecting env dump.' },
      { type: 'todo_list', items: [{ text: 'Verify the secret' }] },
      { type: 'error', message: 'transient stream blip' },
      { type: 'agent_message', text: 'Done' },
    ]);
    expect(raw.usage).toEqual({
      input_tokens: 100,
      cached_input_tokens: 25,
      cache_write_input_tokens: 10,
      output_tokens: 50,
      reasoning_output_tokens: 12,
    });
    expect(result.tokenUsage?.completionDetails).toEqual({
      reasoning: 12,
      cacheCreationInputTokens: 10,
    });
    expect(result.cost).toBeCloseTo(0.0033, 10);
  });

  it('counts noisy deltas without including their payload in raw events by default', async () => {
    const turn = await startMockTurn();
    turn.notify('item/commandExecution/outputDelta', {
      itemId: 'cmd',
      delta: 'large-delta-payload'.repeat(100),
    });
    turn.notify('item/agentMessage/delta', { itemId: 'msg', delta: 'Done' });

    const result = await turn.complete();
    expect(result.output).toBe('Done');
    expect(result.metadata?.codexAppServer.notificationCount).toBe(3);
    expect(JSON.parse(result.raw as string).notifications).toBeUndefined();
    expect(result.raw).not.toContain('large-delta-payload');
  });

  it.each([
    ['reusable', true],
    ['non-reusable', false],
  ])(
    'closes the active %s connection immediately when buffered turn events overflow',
    async (_label, reuseServer) => {
      const turn = await startMockTurn({ reuse_server: reuseServer });
      const chunk = 'x'.repeat(4_000_000);
      turn.notify('item/agentMessage/delta', { itemId: 'stream', delta: chunk });
      turn.notify('item/agentMessage/delta', { itemId: 'stream', delta: chunk });
      expect(turn.server.proc.kill).not.toHaveBeenCalled();
      turn.server.send({
        id: 700,
        method: 'item/commandExecution/requestApproval',
        params: { ...turn.ids, itemId: 'command', command: chunk },
      });
      expect(turn.server.proc.kill).toHaveBeenCalledWith('SIGTERM');
      expect(turn.sent('thread/unsubscribe')).toBeUndefined();
      expect((await turn.result).error).toContain('codex app-server turn events exceeded');
      expect(turn.provider['connections'].size).toBe(0);
    },
  );

  it('sanitizes command text and output in metadata and raw items', async () => {
    const turn = await startMockTurn();
    const secret = 'sk-proj-abcdefghijklmnopqrstuvwxyz123456';
    turn.item({
      type: 'commandExecution',
      id: 'cmd',
      command: 'echo api_key=' + secret,
      status: 'completed',
      aggregatedOutput: 'api_key=' + secret,
      exitCode: 0,
    });

    const result = await turn.complete();
    expect(JSON.stringify(result.metadata)).not.toContain(secret);
    expect(result.raw).not.toContain(secret);
    expect(result.metadata?.codexAppServer.items[0]).toMatchObject({
      command: expect.stringContaining('[REDACTED]'),
      aggregatedOutput: expect.stringContaining('[REDACTED]'),
    });
    expect(JSON.parse(result.raw as string).items[0]).toMatchObject({
      command: expect.stringContaining('[REDACTED]'),
      aggregated_output: expect.stringContaining('[REDACTED]'),
    });
  });

  it.each([
    'Authorization: bearer short-secret-token',
    '{"Authorization":"bearer short-secret-token"}',
    "{'authorization':'basic short-secret-token'}",
    'request failed: {\\"Authorization\\":\\"bearer short-secret-token\\"}',
  ])('redacts authorization credentials from app-server stderr failures: %s', async (stderr) => {
    const server = enqueueServer();
    const provider = new OpenAICodexAppServerProvider();

    const resultPromise = provider.callApi('Crash during startup');
    await server.next('initialize');
    server.stderr.write(`${stderr}\n`);
    exitServer(server, 1);

    const result = await resultPromise;
    expect(result.error).toContain('[REDACTED]');
    expect(result.error).not.toContain('short-secret-token');
  });

  it('detects skills in the app-server home and repo, excluding wildcard and unrelated paths', async () => {
    const turn = await startMockTurn({ cli_env: { HOME: '/tmp/codex-app-server-home' } });
    for (const [id, command] of [
      ['home', '/tmp/codex-app-server-home/.codex/skills/home-skill/SKILL.md --help'],
      ['repo', '.agents/skills/repo-skill/SKILL.md --help'],
      ['wildcard', '.agents/skills/*/SKILL.md --help'],
      ['unrelated', '/tmp/unrelated-project/skills/external/SKILL.md --help'],
    ]) {
      turn.item({
        type: 'commandExecution',
        id,
        command,
        cwd: process.cwd(),
        status: 'completed',
        exitCode: 0,
      });
    }

    const result = await turn.complete();
    expect(result.metadata?.skillCalls).toEqual([
      {
        name: 'home-skill',
        path: '/tmp/codex-app-server-home/.codex/skills/home-skill/SKILL.md',
        source: 'heuristic',
      },
      { name: 'repo-skill', path: '.agents/skills/repo-skill/SKILL.md', source: 'heuristic' },
    ]);
    expect(result.metadata?.attemptedSkillCalls).toBeUndefined();
  });

  it('records only an attempted skill call when the command fails', async () => {
    const turn = await startMockTurn();
    turn.item({
      type: 'commandExecution',
      id: 'cmd',
      command: '.agents/skills/repo-skill/SKILL.md --help',
      cwd: process.cwd(),
      status: 'failed',
      exitCode: 1,
    });

    const result = await turn.complete();
    expect(result.metadata?.skillCalls).toBeUndefined();
    expect(result.metadata?.attemptedSkillCalls).toEqual([
      { name: 'repo-skill', path: '.agents/skills/repo-skill/SKILL.md', source: 'heuristic' },
    ]);
  });

  async function inspectManagedConfig(options: Parameters<typeof enqueueServer>[0]) {
    const server = enqueueServer({
      autoReplyThread: 'thr_config',
      autoReplyText: 'Done',
      ...options,
    });
    const provider = createProvider({ deep_tracing: true, thread_cleanup: 'none' });
    expect((await provider.callApi('Inspect managed config')).output).toBe('Done');
    expect(server.requests('config/read')[0].params).toEqual({ includeLayers: false });
  }

  it.each([
    {
      exporter: {
        'otlp-http': {
          endpoint: 'https://managed.example.com/v1/traces?token=sensitive',
          protocol: 'binary',
        },
      },
      key: 'otel.trace_exporter.otlp-http.endpoint',
      expected: { effectiveOrigin: 'https://managed.example.com', effectiveProtocol: 'binary' },
    },
    { exporter: 'none', key: 'otel.trace_exporter', expected: { effectiveExporter: 'none' } },
    {
      exporter: { console: {} },
      key: 'otel.trace_exporter',
      expected: { effectiveExporter: 'unsupported' },
    },
  ])(
    'warns when managed Codex configuration overrides tracing with $exporter',
    async ({ exporter, key, expected }) => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
      const configOrigin = 'legacyManagedConfigTomlFromMdm';
      await inspectManagedConfig({
        configReadResult: {
          config: { otel: { trace_exporter: exporter } },
          origins: { [key]: { name: { type: configOrigin } } },
        },
      });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Enterprise-managed Codex configuration overrides'),
        expect.objectContaining({
          requestedOrigin: 'http://127.0.0.1:4318',
          requestedProtocol: 'json',
          configOrigin,
          ...expected,
        }),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain('sensitive');
    },
  );

  it('continues deep tracing when an older app-server does not support config/read', async () => {
    await inspectManagedConfig({
      configReadError: { code: -32601, message: 'config/read is not supported' },
    });
  });

  it('waits beyond one second for a deep-tracing app-server to finish flushing', async () => {
    vi.useFakeTimers();
    const server = enqueueServer({ autoReplyThread: 'thr_flush' });
    server.proc.stdin.end.mockImplementation(() => {
      setTimeout(() => exitServer(server, 0), 2_000);
      return server.proc.stdin;
    });

    const provider = createProvider({ deep_tracing: true, thread_cleanup: 'none' });
    const resultPromise = provider.callApi('Wait for delayed exporter flush');
    await vi.advanceTimersByTimeAsync(1_000);

    expect(server.proc.stdin.end).toHaveBeenCalledOnce();
    expect(server.proc.kill).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    await resultPromise;

    expect(server.proc.kill).not.toHaveBeenCalled();
  });

  it('escalates signals when a deep-tracing app-server ignores graceful shutdown', async () => {
    vi.useFakeTimers();
    const server = enqueueServer({ autoReplyThread: 'thr_flush' });
    server.proc.stdin.end.mockImplementation(() => server.proc.stdin);
    server.proc.kill.mockImplementation((signal?: NodeJS.Signals) => {
      server.proc.killed = true;
      if (signal === 'SIGKILL') {
        exitServer(server, 0, signal);
      }
      return true;
    });

    const provider = createProvider({ deep_tracing: true, thread_cleanup: 'none' });

    const resultPromise = provider.callApi('Escalate stalled shutdown');
    await vi.advanceTimersByTimeAsync(0);

    expect(server.proc.stdin.end).toHaveBeenCalledOnce();
    expect(server.proc.kill).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');

    await vi.advanceTimersByTimeAsync(1_000);
    await resultPromise;

    expect(server.proc.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('registers resources again after each completed shutdown', async () => {
    const provider = createProvider();
    expect(providerRegistry.has(provider)).toBe(true);
    await provider.cleanup();
    await provider.cleanup();
    expect(providerRegistry.has(provider)).toBe(false);

    for (const close of [
      () => provider.shutdown(),
      () => providerRegistry.shutdownAll(),
      () => provider.cleanup(),
    ]) {
      const server = enqueueServer({ autoReplyThread: 'reused' });
      expect((await provider.callApi('Reuse')).sessionId).toBe('reused');
      expect(providerRegistry.has(provider)).toBe(true);
      await close();
      expect(providerRegistry.has(provider)).toBe(false);
      expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');
      // A long-lived provider can retain dead subprocesses under distinct connection keys.
      expect(provider['connections'].size).toBe(0);
    }
  });

  describe.each([
    { name: 'Codex app-server', Provider: OpenAICodexAppServerProvider },
    { name: 'Open Interpreter', Provider: OpenInterpreterProvider },
  ])('concurrent $name cleanup', ({ Provider }) => {
    const threadId = 'existing';
    const createTarget = () =>
      new Provider({
        config: {
          working_dir: process.cwd(),
          thread_id: threadId,
          reuse_server: true,
          thread_cleanup: 'none',
        },
      });

    // Keep shutdown pending until the test delivers the child's exit.
    function deferExit(server: MockAppServer) {
      server.proc.stdin.end.mockImplementation(() => server.proc.stdin);
      server.proc.kill.mockImplementation(() => {
        server.proc.killed = true;
        return true;
      });
      return () => exitServer(server, 0, 'SIGTERM');
    }

    it.each(['cleanup', 'shutdown', 'shutdownAll'] as const)(
      'keeps replacement resources registered when an older %s finishes',
      async (method) => {
        vi.useFakeTimers();
        const original = enqueueServer({ autoReplyThread: threadId });
        const fresh = enqueueServer({ autoReplyThread: threadId });
        const provider = createTarget();
        expect((await provider.callApi('Original')).sessionId).toBe(threadId);
        const exit = deferExit(original);
        const cleanup =
          method === 'shutdownAll' ? providerRegistry.shutdownAll() : provider[method]();
        try {
          expect(original.proc.kill).toHaveBeenCalledWith('SIGTERM');
          expect(providerRegistry.has(provider)).toBe(false);
          expect((await provider.callApi('Fresh')).sessionId).toBe(threadId);
          expect(fresh.requests('turn/start')).toHaveLength(1);
        } finally {
          exit();
          await cleanup;
        }

        const home = spawn.mock.calls[1][2].env.INTERPRETER_HOME;
        expect(providerRegistry.has(provider)).toBe(true);
        expect(fresh.proc.kill).not.toHaveBeenCalled();
        if (provider instanceof OpenInterpreterProvider) {
          expect(fs.existsSync(home)).toBe(true);
          expect(providerRegistry.has(provider['delegate'])).toBe(false);
        }
        await providerRegistry.shutdownAll();
        expect(fresh.proc.exitCode).toBe(0);
        expect(providerRegistry.has(provider)).toBe(false);
        if (provider instanceof OpenInterpreterProvider) {
          expect(fs.existsSync(home)).toBe(false);
        }
      },
    );

    it('interrupts active, queued and just accepted calls without reopening the process', async () => {
      vi.useFakeTimers();
      const server = enqueueServer({ autoReplyThread: threadId, holdTurn: true });
      const fresh = enqueueServer({ autoReplyThread: threadId });
      const provider = createTarget();
      const active = provider.callApi('Active');
      await server.next('turn/start');
      const queued = provider.callApi('Queued');
      await vi.advanceTimersByTimeAsync(0);
      expect(server.requests('thread/resume')).toHaveLength(1);

      const exit = deferExit(server);
      const justAccepted = provider.callApi('Accepted');
      const cleanup = provider.cleanup();
      try {
        expect(await active).toMatchObject({
          error: expect.stringContaining('cleanup interrupted active turn'),
        });
        const interrupted = { error: expect.stringContaining('cleanup interrupted queued turn') };
        expect(await queued).toMatchObject(interrupted);
        expect(await justAccepted).toMatchObject(interrupted);
        expect(spawn).toHaveBeenCalledTimes(1);
        expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');
      } finally {
        exit();
        await cleanup;
      }

      expect(providerRegistry.has(provider)).toBe(false);
      expect((await provider.callApi('Fresh')).sessionId).toBe(threadId);
      expect(providerRegistry.has(provider)).toBe(true);
      await provider.cleanup();
      expect(fresh.proc.exitCode).toBe(0);
      expect(providerRegistry.has(provider)).toBe(false);
    });
  });

  it('closes a pending app-server process when cleanup runs during initialization', async () => {
    const server = enqueueServer();

    const provider = createProvider({ startup_timeout_ms: 100, thread_cleanup: 'none' });

    const resultPromise = provider.callApi('Hello');
    await server.next('initialize');

    await provider.cleanup();

    await expect(resultPromise).resolves.toMatchObject({
      error: expect.stringContaining('codex app-server connection closed'),
    });
    expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('surfaces non-retryable error notifications as provider errors', async () => {
    const turn = await startMockTurn();
    turn.notify('error', { willRetry: false, error: { message: 'rate limit exceeded' } });

    expect((await turn.result).error).toContain('rate limit exceeded');
  });

  it('propagates JSON-RPC error responses as provider errors', async () => {
    const server = enqueueServer();

    const provider = createProvider({ thread_cleanup: 'none' });

    const resultPromise = provider.callApi('Hello');
    await reply(server, 'initialize');
    const threadStart = await server.next('thread/start');
    server.send({
      id: threadStart.id,
      error: { code: -32600, message: 'invalid thread params' },
    });

    const result = await resultPromise;
    expect(result.error).toContain('invalid thread params');
  });

  it('returns early when abort signal is already aborted before callApi starts', async () => {
    const provider = createProvider({ thread_cleanup: 'none' });

    const controller = new AbortController();
    controller.abort();

    const result = await provider.callApi('Hello', undefined, {
      abortSignal: controller.signal,
    });

    expect(result.error).toBe('OpenAI Codex app-server call aborted before it started');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('limits a default workspace-write turn to its working directory with no network', async () => {
    const turn = await startMockTurn({ sandbox_mode: 'workspace-write' });
    expect(turn.sent('turn/start').params.sandboxPolicy).toMatchObject({
      type: 'workspaceWrite',
      writableRoots: [process.cwd()],
      networkAccess: false,
    });
    await turn.complete();
  });

  it('passes workspace-write roots and network access to the turn', async () => {
    const extra = path.join(process.cwd(), 'test');
    const turn = await startMockTurn({
      sandbox_mode: 'workspace-write',
      network_access_enabled: true,
      additional_directories: [extra],
    });
    expect(turn.sent('turn/start').params.sandboxPolicy).toMatchObject({
      type: 'workspaceWrite',
      networkAccess: true,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
      writableRoots: [process.cwd(), extra],
      readOnlyAccess: { type: 'fullAccess' },
    });
    await turn.complete();
  });

  it('passes danger-full-access to the turn', async () => {
    const turn = await startMockTurn({ sandbox_mode: 'danger-full-access' });
    expect(turn.sent('turn/start').params.sandboxPolicy).toEqual({ type: 'dangerFullAccess' });
    await turn.complete();
  });

  it('responds with empty answers for user_input policy set to empty', async () => {
    const turn = await startMockTurn({ server_request_policy: { user_input: 'empty' } });
    const response = await turn.request(100, 'item/tool/requestUserInput', {
      questions: [{ id: 'q1', options: [{ label: 'A' }] }],
    });
    expect(response.result.answers.q1).toEqual({ answers: [] });
    turn.item({ id: 'msg', type: 'agentMessage', text: 'Ok' });
    expect((await turn.complete()).output).toBe('Ok');
  });

  it('returns an RPC error for an unsupported request and continues the turn', async () => {
    const turn = await startMockTurn();
    const response = await turn.request(200, 'some/unknownMethod');
    expect(response.error.message).toContain('Unsupported codex app-server request');

    turn.item({ id: 'msg', type: 'agentMessage', text: 'Done' });
    expect((await turn.complete()).output).toBe('Done');
  });

  it('answers mapped questions and ignores inherited entries for questions and dynamic tools', async () => {
    const turn = await startMockTurn({
      server_request_policy: {
        user_input: { q1: 'Option A', q2: ['X', 'Y'] },
        dynamic_tools: { classify: { text: 'configured' } },
      },
    });
    const input = await turn.request(300, 'item/tool/requestUserInput', {
      questions: ['q1', 'q2', 'q3', '__proto__', 'toString'].map((id) => ({ id })),
    });
    expect(input.result.answers.q1).toEqual({ answers: ['Option A'] });
    expect(input.result.answers.q2).toEqual({ answers: ['X', 'Y'] });
    expect(input.result.answers.q3).toEqual({ answers: [] });
    expect(Object.hasOwn(input.result.answers, '__proto__')).toBe(true);
    expect(input.result.answers.__proto__).toEqual({ answers: [] });
    expect(input.result.answers.toString).toEqual({ answers: [] });

    const tool = await turn.request(302, 'item/tool/call', {
      callId: 'tool_inherited',
      tool: 'toString',
      arguments: {},
    });
    expect(tool.result).toEqual({
      contentItems: [{ type: 'inputText', text: 'No dynamic tool response configured.' }],
      success: false,
    });
    await turn.complete();
  });

  it.each(['thread/start', 'thread/resume'])(
    'routes base_url through the native config key for %s',
    async (method) => {
      const turn = await startMockTurn({
        apiKey: 'test-key',
        base_url: 'https://custom.example.com/v1',
        cli_config: {
          openai_base_url: 'https://raw.example.com/v1',
          model_provider: 'openai',
          model_reasoning_effort: 'low',
        },
        model_provider: 'tenant',
        ...(method === 'thread/resume' ? { thread_id: 'thr_base' } : {}),
      });
      const env = spawn.mock.calls[0][2].env;
      expect(env.OPENAI_BASE_URL).toBe('https://custom.example.com/v1');
      expect(env.OPENAI_API_BASE_URL).toBe('https://custom.example.com/v1');
      expect(turn.sent('account/login/start').params).toEqual({
        type: 'apiKey',
        apiKey: 'test-key',
      });

      expect(turn.sent(method).params.modelProvider).toBe('tenant');
      expect(turn.sent(method).params.config).toEqual({
        openai_base_url: 'https://custom.example.com/v1',
        model_provider: 'openai',
        model_reasoning_effort: 'low',
      });
      await turn.complete();
    },
  );
});
