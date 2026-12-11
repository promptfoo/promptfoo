import { getEventListeners } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as esm from '../../../src/esm';
import { loadApiProvider } from '../../../src/providers';
import { createDeferred, mockProcessEnv } from '../../util/utils';
import { withoutCache } from './shared';

import type { OpenAiChatCompletionProvider } from '../../../src/providers/openai/chat';

const native = 'openai:chat:gpt-4o';
const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }];
let directory: string;

aroundEach(withoutCache);
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'promptfoo-chat-preparation-'));
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'));
  return mockProcessEnv({ SNOWFLAKE_ACCOUNT_IDENTIFIER: 'fixture' });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

async function loadFixture(id: string, templated = false) {
  const file = path.join(directory, 'tools.mjs');
  await writeFile(
    file,
    [
      'export const started = Promise.withResolvers();',
      'export const held = Promise.withResolvers();',
      'export function get_tools() { started.resolve(); return held.promise; }',
    ].join('\n'),
  );
  const { started, held } = await esm.importModule(file);
  const reference = 'file://' + file + ':get_tools';
  const config = { tools: templated ? '{{ reference }}' : reference, apiKey: 'key', maxRetries: 0 };
  const provider = await loadApiProvider(id, { options: { config } });
  const snowflake = id.startsWith('snowflake:');
  const context =
    templated || snowflake
      ? {
          vars: { reference },
          prompt: {
            raw: 'fixture',
            label: 'fixture',
            config: snowflake ? { tools: config.tools } : {},
          },
        }
      : undefined;
  return { started, held, provider, context };
}

describe('public Chat tool preparation', () => {
  it.each([
    { id: native, templated: false },
    { id: native, templated: true },
    { id: 'openrouter:fixture/model', templated: false },
    { id: 'snowflake:fixture-model', templated: false },
  ])(
    '$id cancels a held JS tool definition and permits a new request (templated: $templated)',
    async ({ id, templated }) => {
      const { started, held, provider, context } = await loadFixture(id, templated);
      const controller = new AbortController();
      const pending = provider.callApi('fixture', context, { abortSignal: controller.signal });
      try {
        await started.promise;
        controller.abort();
        await expect(Promise.race([pending, nextTurn()])).rejects.toBe(controller.signal.reason);
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      } finally {
        held.resolve(tools);
        await nextTurn();
      }
      expect(globalThis.fetch).not.toHaveBeenCalled();

      vi.mocked(globalThis.fetch).mockResolvedValueOnce(
        Response.json({ choices: [{ message: { content: 'Ready' } }] }),
      );
      const live = await provider.callApi('fixture', context, {
        abortSignal: new AbortController().signal,
      });
      expect(live.output).toBe('Ready');
      expect(
        JSON.parse(vi.mocked(globalThis.fetch).mock.lastCall![1]!.body as string).tools,
      ).toEqual(tools);
    },
  );

  it.each(['openrouter:fixture/model', 'snowflake:fixture-model'])(
    '%s also cancels preparation inside the adapter before invoking a late import',
    async (id) => {
      const { provider, context } = await loadFixture(id);
      const loading = createDeferred<void>();
      const get_tools = vi.fn(() => tools);
      const module = createDeferred<{ get_tools: typeof get_tools }>();
      vi.spyOn(esm, 'importModule').mockImplementationOnce(() => {
        loading.resolve();
        return module.promise;
      });
      const controller = new AbortController();
      const pending = provider.callApi('fixture', context, { abortSignal: controller.signal });
      await loading.promise;
      try {
        controller.abort();
        await expect(Promise.race([pending, nextTurn()])).rejects.toBe(controller.signal.reason);
      } finally {
        module.resolve({ get_tools });
        await nextTurn();
      }
      expect(get_tools).not.toHaveBeenCalled();
      expect(globalThis.fetch).not.toHaveBeenCalled();
    },
  );

  it('wraps an ordinary abort reason and observes a later loader failure', async () => {
    const { started, held, provider } = await loadFixture(native);
    const controller = new AbortController();
    const cause = new Error('Stop preparation');
    const pending = provider.callApi('fixture', undefined, { abortSignal: controller.signal });
    await started.promise;
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      controller.abort(cause);
      await expect(Promise.race([pending, nextTurn()])).rejects.toMatchObject({
        name: 'AbortError',
        message: cause.message,
        cause,
      });
      held.reject(new Error('Loader failed'));
      await nextTurn();
      expect(unhandled).not.toHaveBeenCalled();
      expect(globalThis.fetch).not.toHaveBeenCalled();
    } finally {
      held.resolve(tools);
      process.off('unhandledRejection', unhandled);
    }
  });

  it('preserves a loader error selected before cancellation', async () => {
    const { started, held, provider } = await loadFixture(native);
    const controller = new AbortController();
    const chat = provider as OpenAiChatCompletionProvider;
    const prepare = chat.getOpenAiBody.bind(chat);
    const selected = createDeferred<unknown>();
    vi.spyOn(chat, 'getOpenAiBody').mockImplementation((...args) =>
      prepare(...args).catch((error) => {
        selected.resolve(error);
        controller.abort();
        throw error;
      }),
    );
    const pending = chat.callApi('fixture', undefined, { abortSignal: controller.signal });
    await started.promise;
    held.reject(new Error('Loader failed'));
    const failure = await selected.promise;
    expect(failure).toMatchObject({ message: expect.stringContaining('Loader failed') });
    await expect(pending).rejects.toBe(failure);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
