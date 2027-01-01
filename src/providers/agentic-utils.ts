/**
 * Shared utilities for agentic providers (Claude Agent SDK, OpenCode SDK, etc.)
 *
 * These utilities handle common functionality needed by coding agent providers:
 * - Working directory fingerprinting for cache key generation
 * - Response caching with fingerprint support
 */

import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';

import dedent from 'dedent';
import { getCache, isCacheEnabled } from '../cache';
import logger from '../logger';
import { safeResolve } from '../util/pathUtils';

import type { ApiProvider, ProviderResponse } from '../types/index';

const providerLoadPaths = new WeakMap<ApiProvider, string>();

export function recordProviderLoadPath(provider: ApiProvider, path: string): void {
  providerLoadPaths.set(provider, path);
}

export function getProviderLoadPath(provider: ApiProvider): string | undefined {
  return providerLoadPaths.get(provider);
}

/**
 * Whether a provider runs a coding-agent runtime rather than a plain model API.
 *
 * Keep this list aligned with docs/agents/coding-agent-provider-taxonomy.md.
 */
export function isAgenticProvider(provider: Pick<ApiProvider, 'id'> | null | undefined): boolean {
  if (!provider || typeof provider.id !== 'function') {
    return false;
  }

  let providerId: string;
  try {
    providerId = provider.id();
  } catch {
    return false;
  }

  return [
    'anthropic:claude-agent-sdk',
    'anthropic:claude-code',
    'openai:codex',
    'openai:codex-app-server',
    'openai:codex-desktop',
    'openai:codex-security',
    'openai:codex-sdk',
    'openinterpreter',
    'opencode',
    'opencode:sdk',
  ].some((agenticId) => providerId === agenticId || providerId.startsWith(`${agenticId}:`));
}

/**
 * Security scanners run agentic workflows but cannot return rubric grading verdicts.
 */
export function isAgenticGradingProvider(
  provider: Pick<ApiProvider, 'id'> | null | undefined,
): boolean {
  if (!provider || !isAgenticProvider(provider)) {
    return false;
  }

  const providerId = provider.id();
  return providerId !== 'openai:codex-security' && !providerId.startsWith('openai:codex-security:');
}

/**
 * Timeout for working directory fingerprint generation (ms)
 * Prevents hanging on extremely large directories
 */
const FINGERPRINT_TIMEOUT_MS = 2000;
const STAT_BATCH_SIZE = 32;

/**
 * Resolve a coding-agent working directory relative to the config file directory.
 *
 * `cliState.basePath` tracks the loaded config file's directory. Coding-agent providers
 * use `process.cwd()` only when no config base path is available, which keeps relative
 * paths stable when the same config is run from different shells.
 */
export function resolveAgenticWorkingDir(
  workingDir: string | undefined,
  configBasePath?: string,
): string | undefined {
  if (!workingDir) {
    return undefined;
  }

  return safeResolve(configBasePath ? path.resolve(configBasePath) : process.cwd(), workingDir);
}

/**
 * Get a fingerprint for a working directory to use as a cache key.
 *
 * Covers every entry below the directory, empty directories included: its path, type and
 * permissions, and for anything but a directory its size and modification and change times.
 * A symbolic link is recorded as a link and is not followed. File contents are not read.
 *
 * @param workingDir - Absolute path to the working directory
 * @returns SHA-256 hash fingerprint of the directory state
 * @throws Error if fingerprinting times out or an entry is inaccessible
 */
export async function getWorkingDirFingerprint(workingDir: string): Promise<string> {
  const startTime = Date.now();
  const checkTimeout = () => {
    if (Date.now() - startTime > FINGERPRINT_TIMEOUT_MS) {
      throw new Error('Working directory fingerprint timed out');
    }
  };

  const entries = [workingDir];
  const collect = async (dir: string): Promise<void> => {
    checkTimeout();
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      entries.push(fullPath);
      if (entry.isDirectory()) {
        await collect(fullPath);
      }
    }
  };
  await collect(workingDir);

  const describe = async (entry: string) => {
    // The working directory itself may be a link, so that one is followed.
    const stat = await (entry === workingDir ? fs.stat(entry) : fs.lstat(entry));
    const name = path.relative(workingDir, entry);
    // A file that is created and removed again, like git's index lock, moves its directory's
    // size and times and leaves the workspace as it was.
    return JSON.stringify(
      stat.isDirectory()
        ? [name, stat.mode]
        : [name, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs],
    );
  };

  const metadata: string[] = [];
  for (let i = 0; i < entries.length; i += STAT_BATCH_SIZE) {
    checkTimeout();
    metadata.push(...(await Promise.all(entries.slice(i, i + STAT_BATCH_SIZE).map(describe))));
  }
  metadata.sort(); // Directory listings come back in no fixed order.

  return crypto.createHash('sha256').update(metadata.join('\n')).digest('hex');
}

/**
 * Options for cache operations
 */
export interface AgenticCacheOptions {
  /** Cache key prefix (e.g., 'anthropic:claude-agent-sdk', 'opencode:sdk') */
  cacheKeyPrefix: string;
  /** Working directory path (optional) */
  workingDir?: string;
  /** Whether to bust the cache (read bypass, but still write) */
  bustCache?: boolean;
  /** MCP configuration — when present and cacheMcp is not true, caching is disabled */
  mcp?: unknown;
  /** When true, enables caching even when MCP is configured */
  cacheMcp?: boolean;
}

/**
 * Generate a cache key from arbitrary data using SHA-256 hash
 *
 * @param prefix - Cache key prefix (provider identifier)
 * @param data - Data to hash for the cache key
 * @returns Prefixed SHA-256 hash cache key
 */
export function generateCacheKey(prefix: string, data: Record<string, unknown>): string {
  const stringified = JSON.stringify(data);
  const hash = crypto.createHash('sha256').update(stringified).digest('hex');
  return `${prefix}:${hash}`;
}

/**
 * Initialize cache and check for cached response
 *
 * This handles the common caching pattern used by agentic providers:
 * 1. Check if caching is enabled
 * 2. Generate working directory fingerprint if needed
 * 3. Generate cache key
 * 4. Return cache configuration for use by the provider
 *
 * @param options - Cache options including prefix and working directory
 * @param cacheKeyData - Data to include in the cache key
 * @returns A key and its scoped cache, or undefined when caching is disabled.
 */
export async function initializeAgenticCache(
  options: AgenticCacheOptions,
  cacheKeyData: Record<string, unknown>,
) {
  if (!isCacheEnabled()) {
    return undefined;
  }

  // MCP tools typically interact with external state, so disable caching by default.
  // Users can opt in with cacheMcp: true for deterministic MCP tools.
  if (options.mcp && !options.cacheMcp) {
    return undefined;
  }

  let workingDirFingerprint: string | null = null;

  if (options.workingDir) {
    try {
      workingDirFingerprint = await getWorkingDirFingerprint(options.workingDir);
    } catch (error) {
      logger.error(
        dedent`Error getting working directory fingerprint for cache key - ${options.workingDir}: ${String(error)}

        Caching is disabled.`,
      );
      return undefined;
    }
  }

  const cache = await getCache();
  const cacheKey = generateCacheKey(options.cacheKeyPrefix, {
    ...cacheKeyData,
    workingDirFingerprint,
    ...(options.mcp ? { mcp: options.mcp } : {}),
  });

  return { cache, cacheKey, bustCache: options.bustCache };
}

type AgenticCache = Awaited<ReturnType<typeof initializeAgenticCache>>;

/**
 * Try to get a cached response
 *
 * @param cacheResult - Result from initializeAgenticCache
 * @param debugContext - Context for debug logging (e.g., prompt preview)
 * @returns Cached ProviderResponse if found, undefined otherwise
 */
export async function getCachedResponse(
  cacheResult: AgenticCache,
  debugContext?: string,
): Promise<ProviderResponse | undefined> {
  if (!cacheResult || cacheResult.bustCache) {
    return undefined;
  }

  try {
    const cachedResponse = await cacheResult.cache.get<string | undefined>(cacheResult.cacheKey);
    if (cachedResponse) {
      logger.debug(
        `Returning cached response${debugContext ? ` for ${debugContext}` : ''} (cache key: ${cacheResult.cacheKey})`,
      );
      return { ...JSON.parse(cachedResponse), cached: true };
    }
  } catch (error) {
    logger.error(`Error getting cached response: ${String(error)}`);
  }

  return undefined;
}

/**
 * Cache a provider response
 *
 * @param cacheResult - Result from initializeAgenticCache
 * @param response - The ProviderResponse to cache
 * @param debugContext - Context for debug logging
 */
export async function cacheResponse(
  cacheResult: AgenticCache,
  response: ProviderResponse,
  debugContext?: string,
): Promise<void> {
  if (!cacheResult) {
    return;
  }

  try {
    await cacheResult.cache.set(cacheResult.cacheKey, JSON.stringify(response));
  } catch (error) {
    logger.error(
      `Error caching response${debugContext ? ` for ${debugContext}` : ''}: ${String(error)}`,
    );
  }
}
