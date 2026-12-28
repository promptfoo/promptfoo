import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearCache, getCache, withCacheEnabled } from '../../src/cache';
import {
  type AgenticCacheOptions,
  cacheResponse,
  getCachedResponse,
  initializeAgenticCache,
  isAgenticGradingProvider,
  isAgenticProvider,
  resolveAgenticWorkingDir,
} from '../../src/providers/agentic-utils';

import type { ApiProvider } from '../../src/types/index';

describe('agentic-utils', () => {
  describe('isAgenticProvider', () => {
    const provider = (id: string): ApiProvider => ({ id: () => id, callApi: async () => ({}) });

    it.each([
      'openai:codex-sdk',
      'openai:codex-sdk:gpt-5.5',
      'openai:codex-app-server:gpt-5.5',
      'openai:codex-desktop',
      'anthropic:claude-agent-sdk',
      'anthropic:claude-code:sonnet',
      'muse-code',
      'muse-code:muse-spark-1.2',
      'openinterpreter',
      'openinterpreter:gpt-5.4',
      'opencode',
      'opencode:sdk',
    ])('recognizes %s as a coding-agent provider', (id) => {
      expect(isAgenticProvider(provider(id))).toBe(true);
    });

    it('does not classify plain model providers as coding-agent runtimes', () => {
      expect(isAgenticProvider(provider('openai:responses:gpt-5.5'))).toBe(false);
      expect(isAgenticProvider(provider('anthropic:messages:claude-opus-4-6'))).toBe(false);
    });

    it('recognizes coding-agent runtimes that can return rubric grading verdicts', () => {
      expect(isAgenticGradingProvider(provider('openai:codex-sdk'))).toBe(true);
      expect(isAgenticGradingProvider(provider('anthropic:claude-agent-sdk'))).toBe(true);
      expect(isAgenticGradingProvider(provider('openai:responses:gpt-5.5'))).toBe(false);
    });

    it('uses an explicit grading capability regardless of the display ID', () => {
      const grader = { ...provider('custom-grader'), supportsAgenticGrading: true };
      expect(isAgenticProvider(grader)).toBe(true);
      expect(isAgenticGradingProvider(grader)).toBe(true);
    });

    it('allows coding agents to explicitly decline rubric grading', () => {
      const scanner = { ...provider('openai:codex-sdk'), supportsAgenticGrading: false };
      expect(isAgenticProvider(scanner)).toBe(true);
      expect(isAgenticGradingProvider(scanner)).toBe(false);
    });

    it.each(['openai:codex-security', 'openai:codex-security:gpt-5.6-sol'])(
      'does not classify security scanner %s as a rubric grading provider',
      (id) => {
        expect(isAgenticProvider(provider(id))).toBe(true);
        expect(isAgenticGradingProvider(provider(id))).toBe(false);
      },
    );
  });

  describe('agentic cache', () => {
    function initialize(options: Partial<AgenticCacheOptions> = {}, enabled = true) {
      return withCacheEnabled(enabled, () =>
        initializeAgenticCache({ cacheKeyPrefix: 'agent', ...options }, { prompt: 'hello' }),
      );
    }

    afterEach(async () => {
      vi.restoreAllMocks();
      await clearCache();
    });

    it('returns the stored response for the requested key and marks it cached', async () => {
      const entry = await initialize();
      const response = {
        output: 'answer',
        tokenUsage: { total: 100, prompt: 40, completion: 60 },
        cost: 0.001,
        logProbs: [0.1, 0.2],
        metadata: { custom: 'data' },
        cached: false,
      };
      expect(entry.cacheKey).toMatch(/^agent:/);
      await getCache().set(entry.cacheKey!, JSON.stringify(response));
      await expect(getCachedResponse(entry, 'test context')).resolves.toEqual({
        ...response,
        cached: true,
      });
    });

    it('treats an empty cache and a failed cache lookup as misses', async () => {
      const entry = await initialize();
      await expect(getCachedResponse(entry)).resolves.toBeUndefined();
      vi.spyOn(getCache(), 'get').mockRejectedValue(new Error('Cache unavailable'));
      await expect(getCachedResponse(entry)).resolves.toBeUndefined();
    });

    it('bypasses cache reads while busting the cache and writes the replacement', async () => {
      const entry = await initialize();
      await cacheResponse(entry, { output: 'before' });
      const refresh = await initialize({ bustCache: true });
      const read = vi.spyOn(getCache(), 'get');

      await expect(getCachedResponse(refresh)).resolves.toBeUndefined();
      expect(read).not.toHaveBeenCalled();
      const response = { output: 'after', tokenUsage: { total: 100 } };
      await cacheResponse(refresh, response);
      expect(JSON.parse((await getCache().get<string>(entry.cacheKey!))!)).toEqual(response);
    });

    it('avoids storage when a key is missing or writes are disabled', async () => {
      const entry = await initialize();
      const read = vi.spyOn(getCache(), 'get');
      const write = vi.spyOn(getCache(), 'set');
      await expect(getCachedResponse({ ...entry, cacheKey: undefined })).resolves.toBeUndefined();
      await cacheResponse({ ...entry, shouldWriteCache: false }, { output: 'ignored' });
      expect(read).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    });

    it('disables caching with the global switch or an MCP server without opt-in', async () => {
      const disabled = { shouldReadCache: false, shouldWriteCache: false };
      await expect(initialize({}, false)).resolves.toEqual(disabled);
      await expect(initialize({ mcp: { servers: [{ name: 'search' }] } })).resolves.toEqual(
        disabled,
      );
    });

    it('isolates opted-in responses by MCP server', async () => {
      const forServer = (name: string) =>
        initialize({ mcp: { servers: [{ name }] }, cacheMcp: true });
      const first = await forServer('search');
      const second = await forServer('calendar');
      await cacheResponse(first, { output: 'search result' });
      await cacheResponse(second, { output: 'calendar result' });
      expect(await getCachedResponse(await forServer('search'))).toEqual({
        output: 'search result',
        cached: true,
      });
      expect(await getCachedResponse(await forServer('calendar'))).toEqual({
        output: 'calendar result',
        cached: true,
      });
    });
  });

  describe('resolveAgenticWorkingDir', () => {
    it('should return undefined when no working directory is configured', () => {
      expect(resolveAgenticWorkingDir(undefined, '/test/basePath')).toBeUndefined();
    });

    it('should resolve relative working directories from the config base path', () => {
      expect(resolveAgenticWorkingDir('./workspace', '/test/basePath')).toBe(
        path.resolve('/test/basePath', 'workspace'),
      );
    });

    it('should fall back to process.cwd() when no config base path is available', () => {
      expect(resolveAgenticWorkingDir('./workspace')).toBe(
        path.resolve(process.cwd(), 'workspace'),
      );
    });

    it('should preserve absolute paths and URLs', () => {
      expect(resolveAgenticWorkingDir('/var/tmp/workspace', '/test/basePath')).toBe(
        '/var/tmp/workspace',
      );
      expect(resolveAgenticWorkingDir('file:///var/tmp/workspace', '/test/basePath')).toBe(
        'file:///var/tmp/workspace',
      );
    });
  });
});
