import fs from 'fs/promises';
import os from 'os';
import path from 'path';

import { createCache } from 'cache-manager';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import logger, { winstonLogger } from '../../src/logger';
import { RubyProvider } from '../../src/providers/rubyCompletion';
import { flushPendingScriptProviderCacheWrites } from '../../src/providers/scriptResult';
import * as ruby from '../../src/ruby/rubyUtils';
import * as fileReference from '../../src/util/fileReference';
import { createDeferred } from '../util/utils';

let cache: ReturnType<typeof createCache>;
vi.mock('../../src/cache', () => ({ getCache: () => cache, isCacheEnabled: () => true }));

describe('RubyProvider', () => {
  let directory: string;
  let provider: RubyProvider;

  beforeEach(async () => {
    cache = createCache();
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ruby-provider-test-'));
    await fs.writeFile(path.join(directory, 'chat.rb'), '');
    provider = new RubyProvider(path.join(directory, 'chat.rb'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it('returns before the write settles and handles failures without logging cache data', async () => {
    vi.spyOn(ruby, 'runRuby')
      .mockResolvedValueOnce({ output: 'ok' })
      .mockResolvedValueOnce({ output: 'ok' })
      .mockResolvedValueOnce({ output: 'ok' });
    const warn = vi.spyOn(logger, 'warn');
    const write = createDeferred<void>();
    const set = vi.spyOn(cache, 'set').mockImplementationOnce(async (_key, value) => {
      await write.promise;
      return value;
    });
    try {
      expect(await provider.callApi('slow')).toMatchObject({ output: 'ok' });
      expect(set).toHaveBeenCalledOnce();
    } finally {
      write.resolve();
      await flushPendingScriptProviderCacheWrites();
    }
    set.mockImplementationOnce(() => {
      throw new Error('private cache key');
    });
    expect(await provider.callApi('sync')).toMatchObject({ output: 'ok' });
    set.mockRejectedValueOnce(new Error('private cache key'));
    expect(await provider.callApi('async')).toMatchObject({ output: 'ok' });
    await flushPendingScriptProviderCacheWrites();
    expect(
      warn.mock.calls.filter(([message]) => message === 'RubyProvider failed to cache result'),
    ).toEqual([['RubyProvider failed to cache result'], ['RubyProvider failed to cache result']]);
  });
  it('invokes the selected class method with resolved config and sanitized context after caching the default function', async () => {
    const options = {
      id: 'my-chat',
      config: {
        basePath: directory,
        opaque: 'fake-config-marker',
        model: 'file://model.txt',
        rubyExecutable: 'custom-ruby',
      },
    };
    const logs = (['debug', 'info', 'warn', 'error'] as const).map((level) =>
      vi.spyOn(logger, level),
    );
    const defaultChat = new RubyProvider('file://chat.rb', options);
    const named = new RubyProvider('file://chat.rb:Chat.reply', options);
    const prompt = { raw: 'hello', label: 'conversation' };
    const vars = { name: 'Ana' };
    const test = { metadata: { pluginId: 'policy' } };
    const context = Object.freeze({
      prompt,
      vars,
      test,
      originalProvider: defaultChat,
      logger: winstonLogger,
      getCache: () => cache,
      filters: {},
    });
    await fs.writeFile(path.join(directory, 'model.txt'), 'chat-v2');

    const runRuby = vi
      .spyOn(ruby, 'runRuby')
      .mockResolvedValueOnce({ output: 'default' })
      .mockResolvedValueOnce({ output: 'named' });
    expect(named.id()).toBe('my-chat');
    Object.assign(vars, { context });
    await defaultChat.callApi('hello', context);
    expect(Reflect.get(vars, 'context')).toBe(context);
    expect(runRuby.mock.calls[0][1]).toBe('call_api');
    expect(await named.callApi('hello', context)).toEqual({ output: 'named', cached: false });
    for (const log of logs) {
      expect(JSON.stringify(log.mock.calls)).not.toContain('fake-config-marker');
    }
    const processed = { ...options, config: { ...options.config, model: 'chat-v2' } };
    expect(runRuby).toHaveBeenLastCalledWith(
      path.join(directory, 'chat.rb'),
      'Chat.reply',
      ['hello', processed, { prompt, vars: { name: 'Ana', context: undefined }, test }],
      { rubyExecutable: 'custom-ruby' },
    );
  });

  it('propagates embedding cancellation and discards a late result', async () => {
    const controller = new AbortController();
    const set = vi.spyOn(cache, 'set');
    const reason = new Error('embedding cancelled');
    vi.spyOn(ruby, 'runRuby').mockImplementationOnce(async (_script, _method, args, options) => {
      expect(args).toEqual(['hello', { config: {} }]);
      expect(options?.abortSignal).toBe(controller.signal);
      controller.abort(reason);
      return { embedding: [1] };
    });
    expect(provider.supportsEmbeddingCancellation).toBe(true);
    await expect(
      provider.callEmbeddingApi('hello', undefined, { abortSignal: controller.signal }),
    ).rejects.toBe(reason);
    expect(set).not.toHaveBeenCalled();
  });

  it('does not start a cancelled embedding', async () => {
    const runRuby = vi.spyOn(ruby, 'runRuby');
    const signal = AbortSignal.abort(new Error('already cancelled'));
    await expect(
      provider.callEmbeddingApi('hello', undefined, { abortSignal: signal }),
    ).rejects.toBe(signal.reason);
    expect(runRuby).not.toHaveBeenCalled();
  });

  it('shares one initialization across concurrent and later calls', async () => {
    const ready = createDeferred<{ rubyExecutable: string }>();
    const processConfig = vi
      .spyOn(fileReference, 'processConfigFileReferences')
      .mockReturnValueOnce(ready.promise);
    const configAfterInit = async () => {
      await provider.initialize();
      return provider.config.rubyExecutable;
    };

    const pending = [configAfterInit(), configAfterInit()];
    ready.resolve({ rubyExecutable: 'resolved' });
    expect(await Promise.all(pending)).toEqual(['resolved', 'resolved']);
    await provider.initialize();
    expect(processConfig).toHaveBeenCalledTimes(1);
  });

  it('can retry initialization after a referenced file becomes available', async () => {
    const chat = new RubyProvider('chat.rb', {
      config: { basePath: directory, rubyExecutable: 'file://executable.txt' },
    });
    await expect(chat.initialize()).rejects.toThrow('executable.txt');
    await fs.writeFile(path.join(directory, 'executable.txt'), 'custom-ruby');
    await chat.initialize();
    expect(chat.config.rubyExecutable).toBe('custom-ruby');
  });
});
