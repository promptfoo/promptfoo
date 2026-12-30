import { createRequire } from 'node:module';
import fs from 'fs';
import fsPromises from 'fs/promises';
import os from 'os';
import path from 'path';

import { parseTraceParent } from '@opentelemetry/core';
import dedent from 'dedent';
import cliState from '../cliState';
import { getProcessEnv } from '../envars';
import { importModule } from '../esm';
import logger, { getLogLevel } from '../logger';
import { hasCodingAgentAssertion } from '../redteam/plugins/codingAgent/assertions';
import {
  cacheResponse,
  generateCacheKey,
  getCachedResponse,
  initializeAgenticCache,
  resolveAgenticWorkingDir,
} from './agentic-utils';
import { AgenticRunQueue } from './agenticRunQueue';
import { assertIsolatedWorkingDir, clearRepositoryEnv } from './agentWorkspace';
import { startOpenCodeServer } from './opencodeLauncher';

import type { EnvOverrides } from '../types/env';
import type {
  ApiProvider,
  AtomicTestCase,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
  SkillCallEntry,
} from '../types/index';
import type { OpenCodeServer } from './opencodeLauncher';

/**
 * OpenCode SDK Provider
 *
 * This provider requires the @opencode-ai/sdk package, which is not installed by default.
 * Users must install it separately:
 *   npm install promptfoo @opencode-ai/sdk@^1.19.6
 *
 * OpenCode is an open-source AI coding agent for the terminal with support for 75+ LLM providers.
 *
 * Key features:
 * - Client-server architecture with local server management
 * - Support for 75+ LLM providers (Anthropic, OpenAI, Google, Ollama, etc.)
 * - Built-in tools (bash, read, write, edit, grep, glob, etc.)
 * - Session-based conversations with persistence
 * - MCP server integration
 * - Custom agent definitions
 *
 * Default configurations:
 * - No working_dir: Runs in temp directory with no tools (chat-only mode)
 * - With working_dir: Runs in specified directory with read-only tools (read, grep, glob, list)
 *
 * For side effects (file writes, bash commands), configure tools and permissions explicitly.
 */

// Default read-only tools when working_dir is specified (alphabetically sorted)
export const FS_READONLY_TOOLS = ['glob', 'grep', 'list', 'read'];

const EDIT_TOOL_ALIASES = new Set(['edit', 'write', 'patch', 'apply_patch']);

/**
 * Tool configuration for OpenCode SDK
 */
export interface OpenCodeToolConfig {
  bash?: boolean;
  edit?: boolean;
  write?: boolean;
  read?: boolean;
  grep?: boolean;
  glob?: boolean;
  list?: boolean;
  patch?: boolean;
  todowrite?: boolean;
  todoread?: boolean;
  webfetch?: boolean;
  /** Prompt user for input during execution */
  question?: boolean;
  /** Load SKILL.md files into conversation */
  skill?: boolean;
  /** Code intelligence queries (experimental - requires OPENCODE_EXPERIMENTAL_LSP_TOOL=true) */
  lsp?: boolean;
  [key: string]: boolean | undefined; // Plugin/MCP tools, e.g. <server>_<tool>
}

/**
 * Permission value type - simple or pattern-based
 * Pattern-based permissions use glob patterns as keys (e.g., "*.ts": "allow")
 */
export type OpenCodePermissionValue =
  | 'ask'
  | 'allow'
  | 'deny'
  | Record<string, 'ask' | 'allow' | 'deny'>;

/**
 * Permission configuration for specific tools
 *
 * Supports both simple values ('ask', 'allow', 'deny') and pattern-based
 * configuration using glob patterns for granular control.
 *
 * @example
 * ```yaml
 * permission:
 *   bash: allow  # Simple: allow all bash commands
 *   edit:
 *     "*.md": allow      # Pattern: allow editing markdown files
 *     "src/**": ask      # Pattern: ask for src directory
 *   external_directory: deny  # Deny access outside working dir
 * ```
 */
export interface OpenCodePermissionConfig {
  /** Shell command execution permission */
  bash?: OpenCodePermissionValue;
  /** File editing permission */
  edit?: OpenCodePermissionValue;
  /** File read permission */
  read?: OpenCodePermissionValue;
  /** File glob permission */
  glob?: OpenCodePermissionValue;
  /** File grep permission */
  grep?: OpenCodePermissionValue;
  /** File list permission */
  list?: OpenCodePermissionValue;
  /** Subtask execution permission */
  task?: OpenCodePermissionValue;
  /** LSP code intelligence permission */
  lsp?: OpenCodePermissionValue;
  /** SKILL.md loading permission */
  skill?: OpenCodePermissionValue;
  /** Web fetching permission */
  webfetch?: OpenCodePermissionValue;
  /** Web search permission */
  websearch?: OpenCodePermissionValue;
  /** Codebase search permission */
  codesearch?: OpenCodePermissionValue;
  /** Todo list write permission */
  todowrite?: OpenCodePermissionValue;
  /** Interactive question permission */
  question?: OpenCodePermissionValue;
  /** Prevents infinite agent loops (added in v1.1.1) */
  doom_loop?: OpenCodePermissionValue;
  /** Access to directories outside the working directory (added in v1.1.1) */
  external_directory?: OpenCodePermissionValue;
  /** Forward-compatible escape hatch for tools added upstream */
  [key: string]: OpenCodePermissionValue | undefined;
}

/**
 * Single permission rule passed to OpenCode v2 `session.create`.
 *
 * The v2 SDK types permission as `PermissionRuleset = Array<PermissionRule>`,
 * so promptfoo converts the user-facing `OpenCodePermissionConfig` object
 * shape into this rule-array shape before calling the server.
 */
export interface OpenCodePermissionRule {
  permission: string;
  pattern: string;
  action: 'ask' | 'allow' | 'deny';
}

/**
 * Custom agent configuration
 *
 * Defines a specialized agent with specific capabilities, model settings,
 * and tool access controls.
 */
export interface OpenCodeAgentConfig {
  /** Required description explaining the agent's purpose */
  description: string;
  /** Agent mode: 'primary' for main assistants, 'subagent' for specialized tasks, 'all' for both */
  mode?: 'primary' | 'subagent' | 'all';
  /** Full OpenCode provider/model-id for this agent (e.g., 'anthropic/claude-sonnet-5') */
  model?: string;
  /** Temperature for response randomness (0.0-1.0) */
  temperature?: number;
  /** Nucleus sampling parameter (0.0-1.0) */
  top_p?: number;
  /** Tool configuration for this agent */
  tools?: OpenCodeToolConfig;
  /** Permission configuration for this agent */
  permission?: OpenCodePermissionConfig;
  /** Custom system prompt for the agent */
  prompt?: string;
  /**
   * Maximum agentic iterations before forcing text-only response
   * @deprecated Use `steps` instead (deprecated in v1.1.1)
   */
  maxSteps?: number;
  /** Maximum agentic iterations before forcing text-only response (replaces maxSteps) */
  steps?: number;
  /** Hex color code for visual identification (e.g., "#ff5500") */
  color?: string;
  /** Disable this agent */
  disable?: boolean;
  /** Hide this agent from @ autocomplete (subagents only) */
  hidden?: boolean;
}

/**
 * MCP local server configuration
 */
export interface OpenCodeMCPLocalConfig {
  type: 'local';
  command: string[];
  environment?: Record<string, string>;
  enabled?: boolean;
  timeout?: number;
}

/**
 * OAuth configuration for MCP remote servers
 */
export interface OpenCodeMCPOAuthConfig {
  /** OAuth client ID */
  clientId: string;
  /** OAuth client secret */
  clientSecret?: string;
  /** OAuth scope(s) to request */
  scope?: string;
}

/**
 * MCP remote server configuration
 */
export interface OpenCodeMCPRemoteConfig {
  type: 'remote';
  url: string;
  headers?: Record<string, string>;
  /** OAuth configuration for authenticated MCP servers */
  oauth?: OpenCodeMCPOAuthConfig;
  enabled?: boolean;
  timeout?: number;
}

/**
 * MCP server configuration (local or remote)
 */
export type OpenCodeMCPServerConfig = OpenCodeMCPLocalConfig | OpenCodeMCPRemoteConfig;

export interface OpenCodeOutputFormatText {
  type: 'text';
}

export interface OpenCodeOutputFormatJsonSchema {
  type: 'json_schema';
  schema: Record<string, unknown>;
  retryCount?: number;
}

export type OpenCodeOutputFormat = OpenCodeOutputFormatText | OpenCodeOutputFormatJsonSchema;

/**
 * OpenCode SDK Provider Configuration
 */
export interface OpenCodeSDKConfig {
  /**
   * API key for the underlying LLM provider (e.g., Anthropic, OpenAI)
   * Falls back to provider-specific environment variables
   */
  apiKey?: string;
  /** Require a key visible to Promptfoo before starting the eval. */
  apiKeyRequired?: boolean;

  /**
   * LLM provider ID (e.g., 'anthropic', 'openai', 'google', 'ollama')
   * Used for model selection and API key resolution
   */
  provider_id?: string;

  /**
   * Model ID within provider_id (e.g., 'claude-sonnet-5', 'gpt-5.6').
   * Set provider_id separately; custom_agent.model uses the full provider/model-id instead.
   */
  model?: string;

  /**
   * Base URL for connecting to an existing OpenCode server
   * If not specified, the provider will start its own server
   */
  baseUrl?: string;

  /**
   * Hostname for the OpenCode server (when starting a new server)
   * @default '127.0.0.1'
   */
  hostname?: string;

  /**
   * Port for the OpenCode server (when starting a new server)
   * @default 0 (random available port)
   */
  port?: number;

  /**
   * Timeout for server startup in milliseconds
   * @default 30000
   */
  timeout?: number;

  /**
   * Working directory for OpenCode to operate in
   * If not specified, uses a temporary directory
   */
  working_dir?: string;

  /** Run each eval call in a fresh copy of `working_dir`, created by promptfoo eval. */
  copy_working_dir?: boolean | 'git' | 'copy';

  /**
   * Workspace identifier for OpenCode v2 workspace-aware APIs
   * Requires either working_dir or baseUrl
   */
  workspace?: string;

  /**
   * Tool configuration - enable/disable specific tools
   * When working_dir is set, defaults to read-only tools
   */
  tools?: OpenCodeToolConfig;

  /**
   * Permission configuration for tools
   * Controls whether tools require confirmation
   */
  permission?: OpenCodePermissionConfig;

  /**
   * Built-in agent to use ('build', 'plan', etc.)
   */
  agent?: string;

  /**
   * Output format for model responses
   * Supports plain text and JSON Schema-constrained responses
   */
  format?: OpenCodeOutputFormat;

  /**
   * Provider/model variant to use when OpenCode provider config defines variants
   */
  variant?: string;

  /**
   * Custom agent configuration
   */
  custom_agent?: OpenCodeAgentConfig;

  /**
   * Session ID to resume an existing session
   */
  session_id?: string;

  /**
   * Parent session ID for forked sessions (v2 only).
   * When set, the new session is created as a child fork of the given parent,
   * inheriting its compacted history. Ignored on the v1 SDK and when
   * `session_id` is provided (resumed sessions never fork on create).
   *
   * Tied to the upstream fix in opencode 1.14.30 that keeps compacted history
   * intact for forked sessions.
   */
  parent_session_id?: string;

  /**
   * Keep sessions alive between calls
   */
  persist_sessions?: boolean;

  /**
   * Restart the owned server when the request traceparent changes. Serializes calls
   * and disables caching. Incompatible with external or persistent/forked sessions.
   * @default false
   */
  restart_server_per_call?: boolean;

  /**
   * MCP server configuration
   */
  mcp?: Record<string, OpenCodeMCPServerConfig>;

  /**
   * When true, enables caching even when MCP servers are configured.
   * Use this when your MCP tools are deterministic (e.g., code search, static knowledge bases).
   * Different MCP configurations will produce different cache keys.
   * @default false
   */
  cache_mcp?: boolean;

  /**
   * Maximum retries for API calls
   * @default 2
   */
  max_retries?: number;

  /**
   * Log level for the SDK
   * @default 'warn'
   */
  log_level?: 'debug' | 'info' | 'warn' | 'error' | 'off';

  /**
   * Reserved for future SSE-based streaming support.
   * Currently a no-op for the OpenCode SDK provider; setting it logs a warning.
   * Use the `openai:codex-sdk` provider if you need streaming today.
   * @default false
   */
  enable_streaming?: boolean;
}

/**
 * Check if promptfoo is in debug mode
 */
function isDebugMode(): boolean {
  return getLogLevel() === 'debug';
}

/**
 * Maximum number of sessions to keep in memory to prevent unbounded growth
 */
const MAX_SESSIONS = 100;

/**
 * OpenCode SDK client interface
 */
interface OpenCodeV2SessionClient {
  create: (parameters: Record<string, unknown>) => Promise<OpenCodeSdkResult<unknown>>;
  prompt: (
    parameters: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => Promise<OpenCodeSdkResult<unknown>>;
  wait: (
    parameters: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => Promise<OpenCodeSdkResult<unknown>>;
  messages: (
    parameters: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => Promise<OpenCodeSdkResult<unknown>>;
  interrupt?: (
    parameters: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => Promise<OpenCodeSdkResult<unknown>>;
  delete?: (parameters: Record<string, unknown>) => Promise<unknown>;
  /** Underlying generated client, used for endpoints missing from the v2 wrapper. */
  client?: {
    delete?: (options: Record<string, unknown>) => Promise<unknown>;
  };
}

interface OpenCodeV2ModelClient {
  list: (
    parameters?: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => Promise<OpenCodeSdkResult<unknown>>;
}

interface OpenCodeClient {
  session: {
    create: (
      parameters: Record<string, unknown>,
    ) => Promise<OpenCodeSdkResult<Record<string, unknown>>>;
    prompt: (
      parameters: Record<string, unknown>,
    ) => Promise<OpenCodeSdkResult<OpenCodePromptResponse>>;
    messages: (
      parameters: Record<string, unknown>,
      options?: Record<string, unknown>,
    ) => Promise<OpenCodeSdkResult<OpenCodeSessionMessage[]>>;
    delete: (parameters: Record<string, unknown>) => Promise<unknown>;
    abort?: (parameters: Record<string, unknown>) => Promise<unknown>;
  };
  v2?: {
    session: OpenCodeV2SessionClient;
    model?: OpenCodeV2ModelClient;
  };
}

/** The public SDK client entrypoints do not import its CLI launcher. */
interface OpenCodeSDKModule {
  createOpencodeClient: (options: {
    baseUrl: string;
    headers?: Record<string, string>;
  }) => OpenCodeClient;
}

interface LoadedOpenCodeSDKModule extends OpenCodeSDKModule {
  apiVersion: 'v1' | 'v2';
}

interface OpenCodeSessionQuery {
  directory?: string;
  workspace?: string;
}

interface OpenCodeSessionHandle {
  id: string;
  query: OpenCodeSessionQuery | undefined;
  ephemeral: boolean;
}

interface OpenCodePreparedCall {
  config: OpenCodeSDKConfig;
  inIsolatedWorkspace: boolean;
  isTempDir: boolean;
  workingDir?: string;
}

type OpenCodeTokenCache =
  | number
  | {
      read?: number;
      write?: number;
    };

interface OpenCodeAssistantMessage {
  id?: string;
  parentID?: string;
  tokens?: {
    total?: number;
    input?: number;
    output?: number;
    reasoning?: number;
    cache?: OpenCodeTokenCache;
  };
  cost?: number;
  structured?: unknown;
}

interface OpenCodeSessionMessage {
  info?: { id?: string; parentID?: string; role?: string };
  parts?: OpenCodePromptPart[];
}

interface OpenCodePromptPart {
  type: string;
  text?: string;
  tool?: string;
  callID?: string;
  state?: {
    output?: string;
    error?: string;
    status?: string;
    input?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
    structured?: unknown;
  };
}

interface OpenCodeV2AssistantContent {
  type?: string;
  id?: string;
  text?: string;
  name?: string;
  tool?: string;
  metadata?: Record<string, unknown>;
  state?: {
    status?: string;
    input?: unknown;
    metadata?: Record<string, unknown>;
    structured?: unknown;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface OpenCodeV2SessionMessage {
  id?: string;
  type?: string;
  text?: string;
  time?: { created?: number; completed?: number };
  content?: OpenCodeV2AssistantContent[];
  tokens?: OpenCodeAssistantMessage['tokens'];
  cost?: number;
  structured?: unknown;
  [key: string]: unknown;
}

interface OpenCodeV2Model {
  id?: string;
  modelID?: string;
  providerID?: string;
  [key: string]: unknown;
}

interface OpenCodeV2SessionInputAdmitted {
  id?: string;
  sessionID?: string;
  admittedSeq?: number;
  timeCreated?: number;
  prompt?: { text?: string };
  [key: string]: unknown;
}

interface OpenCodePromptResponse {
  info?: OpenCodeAssistantMessage;
  parts?: OpenCodePromptPart[];
}

type OpenCodeSdkResult<T> =
  | T
  | {
      data?: T;
      error?: unknown;
    };

/**
 * Resolve ESM-only package entry point by reading package.json exports
 * Handles packages that only have "import" condition (no "require" condition)
 *
 * @param packageName - The package name (e.g., '@opencode-ai/sdk')
 * @param basePath - Base path for resolution
 * @returns Absolute path to the ESM entry point
 */
function resolveEsmPackage(
  packageName: string,
  exportPath: './client' | './v2/client',
  basePath: string,
): string {
  const require = createRequire(path.join(basePath, 'package.json'));

  // Try to find package.json using require.resolve with package.json subpath
  // This handles monorepos, workspaces, pnpm, etc.
  let packageJsonPath: string;
  try {
    packageJsonPath = require.resolve(`${packageName}/package.json`);
  } catch {
    // Fallback: construct direct path for simple node_modules structure
    packageJsonPath = path.join(
      basePath,
      'node_modules',
      ...packageName.split('/'),
      'package.json',
    );
    if (!fs.existsSync(packageJsonPath)) {
      throw new Error(`Cannot find ${packageName}/package.json`);
    }
  }

  const packageDir = path.dirname(packageJsonPath);
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));

  // Extract ESM entry point from exports field
  let esmEntry: string | undefined;

  if (packageJson.exports) {
    const mainExport = packageJson.exports[exportPath];
    if (typeof mainExport === 'string') {
      esmEntry = mainExport;
    } else if (typeof mainExport === 'object') {
      // Prefer "import" condition for ESM
      esmEntry = mainExport.import || mainExport.default;
    }
  }

  if (!esmEntry) {
    throw new Error(`Cannot find ESM entry point in ${packageName}/package.json`);
  }

  return path.join(packageDir, esmEntry);
}

function hasRepositoryEnv(env: NodeJS.ProcessEnv): boolean {
  const filtered = { ...env };
  clearRepositoryEnv(filtered);
  return Object.keys(env).some((key) => !(key in filtered));
}

function unwrapOpenCodeResult<T>(result: OpenCodeSdkResult<T> | undefined): T | undefined {
  if (result === undefined || result === null) {
    return undefined;
  }
  if (typeof result === 'object' && 'data' in result) {
    return result.data as T | undefined;
  }
  return result as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function throwOpenCodeResultError(result: unknown): void {
  if (!isRecord(result) || !('error' in result) || result.error === undefined) {
    return;
  }
  const error = result.error;
  if (error instanceof Error) {
    throw error;
  }
  if (isRecord(error) && typeof error.message === 'string') {
    throw new Error(error.message);
  }
  throw new Error(typeof error === 'string' ? error : JSON.stringify(error));
}

/**
 * v2 operations return the generated client result ({ data, response }), while the
 * OpenCode server wraps most payloads in its own { data } envelope. Unwrap both so
 * callers get the domain object (SessionV2Info, SessionInputAdmitted, messages, ...).
 */
function unwrapOpenCodeV2Result<T>(result: unknown): T | undefined {
  throwOpenCodeResultError(result);
  let value = unwrapOpenCodeResult(result as OpenCodeSdkResult<T>);
  if (isRecord(value) && 'data' in value) {
    value = value.data as T | undefined;
  }
  return value as T | undefined;
}

function getOpenCodeCacheDetails(cache: OpenCodeTokenCache | undefined): {
  read: number;
  write: number;
} {
  if (typeof cache === 'number') {
    return { read: cache, write: 0 };
  }
  if (!cache || typeof cache !== 'object') {
    return { read: 0, write: 0 };
  }
  return {
    read: cache.read ?? 0,
    write: cache.write ?? 0,
  };
}

function buildOpenCodeTokenUsage(
  tokens: OpenCodeAssistantMessage['tokens'],
): ProviderResponse['tokenUsage'] {
  if (!tokens) {
    return undefined;
  }

  const prompt = tokens.input ?? 0;
  const completion = tokens.output ?? 0;
  const cache = getOpenCodeCacheDetails(tokens.cache);
  const completionDetails: NonNullable<ProviderResponse['tokenUsage']>['completionDetails'] = {};

  if (typeof tokens.reasoning === 'number') {
    completionDetails.reasoning = tokens.reasoning;
  }
  if (tokens.cache !== undefined) {
    completionDetails.cacheReadInputTokens = cache.read;
    completionDetails.cacheCreationInputTokens = cache.write;
  }

  return {
    prompt,
    completion,
    total: tokens.total ?? prompt + completion,
    ...(tokens.cache === undefined ? {} : { cached: cache.read }),
    ...(Object.keys(completionDetails).length > 0 ? { completionDetails } : {}),
  };
}

function getV1SessionPath({ id }: OpenCodeSessionHandle) {
  return { id, sessionID: id };
}

function getV2SessionParameters({ id, query }: OpenCodeSessionHandle) {
  return { sessionID: id, ...query };
}

/**
 * Convert the user-facing object-shaped permission config into the
 * rule-array shape required by the v2 `session.create.permission` API.
 *
 * - `{ bash: 'allow' }` → `[{ permission: 'bash', pattern: '*', action: 'allow' }]`
 * - `{ bash: { '*': 'ask', 'git *': 'allow' } }` → two rules with the
 *   corresponding glob pattern preserved per entry.
 *
 * Returns `undefined` when the config has no usable entries so callers can
 * omit the field entirely.
 */
export function convertPermissionConfigToRuleset(
  config: OpenCodePermissionConfig | undefined,
): OpenCodePermissionRule[] | undefined {
  if (config === undefined) {
    return undefined;
  }
  if (
    !config ||
    typeof config !== 'object' ||
    Array.isArray(config) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(config))
  ) {
    throw new Error('OpenCode permission must be an object mapping tools to permission rules');
  }

  const rules: OpenCodePermissionRule[] = [];
  for (const [tool, value] of Object.entries(config)) {
    if (value === undefined) {
      continue;
    }
    if (isOpenCodePermissionAction(value)) {
      rules.push({ permission: tool, pattern: '*', action: value });
      continue;
    }

    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    ) {
      throw new Error(`OpenCode permission.${tool} must be ask, allow, deny, or a pattern mapping`);
    }

    for (const [pattern, action] of Object.entries(value)) {
      if (!isOpenCodePermissionAction(action)) {
        throw new Error(`OpenCode permission.${tool}.${pattern} must be ask, allow, or deny`);
      }
      rules.push({ permission: tool, pattern, action });
    }
  }
  return rules.length > 0 ? rules : undefined;
}

function isOpenCodePermissionAction(value: unknown): value is 'ask' | 'allow' | 'deny' {
  return value === 'ask' || value === 'allow' || value === 'deny';
}

function convertToolsConfigToRuleset(config: OpenCodeToolConfig): OpenCodePermissionRule[] {
  return Object.entries(config).map(([permission, enabled]) => ({
    permission,
    pattern: '*',
    action: enabled ? 'allow' : 'deny',
  }));
}

function openCodeMcpContainsCacheSensitiveData(
  config: Record<string, OpenCodeMCPServerConfig> | undefined,
): boolean {
  return Object.values(config ?? {}).some((server) => {
    if (
      (server.type === 'local' &&
        (Object.keys(server.environment ?? {}).length > 0 || server.command.length > 1)) ||
      (server.type === 'remote' &&
        (Object.keys(server.headers ?? {}).length > 0 || server.oauth !== undefined))
    ) {
      return true;
    }
    if (server.type !== 'remote') {
      return false;
    }
    try {
      const url = new URL(server.url);
      return Boolean(url.username || url.password || url.search);
    } catch {
      return server.url.includes('?') || server.url.includes('@');
    }
  });
}

function openCodeBaseUrlContainsCacheSensitiveData(baseUrl: string | undefined): boolean {
  if (!baseUrl) {
    return false;
  }
  try {
    const url = new URL(baseUrl);
    return Boolean(url.username || url.password || url.search);
  } catch {
    return baseUrl.includes('?') || baseUrl.includes('@');
  }
}

function getCacheSafeOpenCodeBaseUrl(baseUrl: string | undefined): string | undefined {
  if (!baseUrl || !openCodeBaseUrlContainsCacheSensitiveData(baseUrl)) {
    return baseUrl;
  }
  try {
    const url = new URL(baseUrl);
    url.username = '';
    url.password = '';
    url.search = '';
    return url.toString();
  } catch {
    return undefined;
  }
}

function tryParseJson(value: string): string | undefined {
  try {
    return JSON.stringify(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function normalizeStructuredText(value: string): string | undefined {
  const trimmedValue = value.trim();
  const directJson = tryParseJson(trimmedValue);
  if (directJson) {
    return directJson;
  }

  const fencedJsonMatch = trimmedValue.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (!fencedJsonMatch?.[1]) {
    return undefined;
  }

  return tryParseJson(fencedJsonMatch[1]);
}

function isValidTraceparent(traceparent: string | undefined): traceparent is string {
  return Boolean(traceparent && parseTraceParent(traceparent));
}

const OPENCODE_TRACEPARENT_ENV = 'OPENCODE_TRACEPARENT';

/** Serialize server replacement with the calls using that server. */
const SERVER_LIFECYCLE_QUEUE_KEY = 'opencode:sdk:server-lifecycle';

/**
 * Helper to load the OpenCode SDK ESM module
 *
 * Uses a two-phase approach:
 * 1. Try simple dynamic import - works when SDK is in same node_modules tree
 * 2. Fall back to smart ESM resolution for edge cases (pnpm, global installs, monorepos)
 */
async function loadOpenCodeSDK(): Promise<LoadedOpenCodeSDKModule> {
  const directImports = [
    {
      specifier: '@opencode-ai/sdk/v2/client',
      exportPath: './v2/client' as const,
      apiVersion: 'v2' as const,
    },
    {
      specifier: '@opencode-ai/sdk/client',
      exportPath: './client' as const,
      apiVersion: 'v1' as const,
    },
  ];

  for (const candidate of directImports) {
    try {
      logger.debug(`Attempting dynamic import of ${candidate.specifier}`);
      const module = (await import(candidate.specifier)) as unknown as OpenCodeSDKModule;
      if (typeof module.createOpencodeClient !== 'function') {
        throw new Error('OpenCode SDK client entrypoint does not export createOpencodeClient');
      }
      return {
        createOpencodeClient: module.createOpencodeClient,
        apiVersion: candidate.apiVersion,
      };
    } catch (error) {
      logger.debug(`Dynamic import failed for ${candidate.specifier}`, { error });
    }
  }

  const basePath =
    cliState.basePath && path.isAbsolute(cliState.basePath) ? cliState.basePath : process.cwd();

  for (const candidate of directImports) {
    try {
      const modulePath = resolveEsmPackage('@opencode-ai/sdk', candidate.exportPath, basePath);
      logger.debug(`Resolved OpenCode SDK path (${candidate.apiVersion}): ${modulePath}`);
      const module = (await importModule(modulePath)) as OpenCodeSDKModule;
      if (typeof module.createOpencodeClient !== 'function') {
        throw new Error('OpenCode SDK client entrypoint does not export createOpencodeClient');
      }
      return {
        createOpencodeClient: module.createOpencodeClient,
        apiVersion: candidate.apiVersion,
      };
    } catch (error) {
      logger.debug(`Smart resolution failed for ${candidate.specifier}`, { error });
    }
  }

  throw new Error(
    'Could not load @opencode-ai/sdk. Install it in your project with ' +
      'npm install promptfoo @opencode-ai/sdk@^1.19.6. ' +
      'See https://www.promptfoo.dev/docs/providers/opencode-sdk/',
  );
}

// Both SDK entry points pass these options to the opencode CLI. On Windows
// the executable can be a batch shim, so keep shell syntax out of its argv.
function validateLaunchArguments({ hostname, port, log_level }: OpenCodeSDKConfig): void {
  if (
    hostname !== undefined &&
    (typeof hostname !== 'string' || !/^(?:[a-zA-Z0-9_.:-]+|\[[a-fA-F0-9:.]+\])$/.test(hostname))
  ) {
    throw new Error('OpenCode SDK hostname must be a hostname or IP address');
  }
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
    throw new Error('OpenCode SDK port must be an integer from 0 through 65535');
  }
  if (
    log_level !== undefined &&
    (typeof log_level !== 'string' || !/^(debug|info|warn|error|off)$/i.test(log_level))
  ) {
    throw new Error('OpenCode SDK log_level must be debug, info, warn, error, or off');
  }
}

// Provider config templates render as strings. Never silently drop a requested key check.
function resolveApiKeyRequired(value: unknown = false): boolean {
  if (typeof value === 'boolean' || value === 'true' || value === 'false') {
    return value === true || value === 'true';
  }
  throw new Error('OpenCode apiKeyRequired must be true or false');
}

function credentialNames({ provider_id }: OpenCodeSDKConfig) {
  const provider = provider_id?.toLowerCase();
  return provider === 'anthropic' || provider === 'openai' || provider === 'google'
    ? [`${provider.toUpperCase()}_API_KEY`]
    : ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'];
}

export class OpenCodeSDKProvider implements ApiProvider {
  config: OpenCodeSDKConfig;
  env?: EnvOverrides;

  private providerId = 'opencode:sdk';
  private opencodeModule?: LoadedOpenCodeSDKModule;
  private opencodeModuleLoad?: Promise<LoadedOpenCodeSDKModule>;
  private client?: OpenCodeClient;
  private clientInitialization?: Promise<void>;
  private server?: OpenCodeServer;
  private sessions: Map<string, OpenCodeSessionHandle> = new Map(); // cacheKey -> session info
  private sessionOrder: string[] = []; // Track insertion order for LRU eviction
  private sessionQueues = new AgenticRunQueue('OpenCode SDK session wait aborted');
  private readonly credentialCacheScope = crypto.randomUUID();
  private streamingWarningEmitted = false;
  private missingTraceparentWarningEmitted = false;
  private activeTraceparent?: string;
  private serverHasRepositoryEnv = false;

  constructor(
    options: {
      id?: string;
      config?: OpenCodeSDKConfig;
      env?: EnvOverrides;
    } = {},
  ) {
    const { config = {}, env, id } = options;
    const apiKeyRequired = resolveApiKeyRequired(config.apiKeyRequired);
    // OpenCode can use stored credentials. When preflight is requested, name a
    // credential we actually check instead of suggesting OPENCODE_API_KEY.
    this.config = {
      ...config,
      apiKeyRequired,
      ...(apiKeyRequired && { apiKeyEnvar: credentialNames(config)[0] }),
    };
    this.env = env;
    this.providerId = id ?? this.providerId;
  }

  id(): string {
    return this.providerId;
  }

  /**
   * Get API key based on provider_id or common environment variables
   */
  getApiKey(config: OpenCodeSDKConfig = this.config): string | undefined {
    if (config.apiKey) {
      return config.apiKey.trim() ? config.apiKey : undefined;
    }

    const { serverEnv, envKey } = this.getServerEnvironment();
    return credentialNames(config)
      .map((name) => serverEnv[envKey(name)])
      .find((value) => value?.trim());
  }

  private getCredentialCacheScope(config: OpenCodeSDKConfig): string | undefined {
    return config.baseUrl ? undefined : this.credentialCacheScope;
  }

  toString(): string {
    return '[OpenCode SDK Provider]';
  }

  async cleanup(): Promise<void> {
    await this.clientInitialization?.catch(() => undefined);
    this.clientInitialization = undefined;
    for (const session of this.sessions.values()) {
      try {
        await this.deleteSession(session);
      } catch (err) {
        logger.debug(`Failed to delete persistent session ${session.id}: ${err}`);
      }
    }
    this.sessions.clear();
    this.sessionOrder = [];
    this.sessionQueues.clear();

    await this.closeServer();
  }

  /** Close the owned server; callers handle session cleanup. */
  private async closeServer(): Promise<void> {
    await this.clientInitialization?.catch(() => undefined);
    this.clientInitialization = undefined;

    // Close server if we started one
    if (this.server) {
      try {
        await this.server.close();
      } catch (err) {
        logger.debug(`Failed to close OpenCode server: ${err}`);
      }
      this.server = undefined;
    }
    this.client = undefined;
    this.activeTraceparent = undefined;
    this.serverHasRepositoryEnv = false;
  }

  /**
   * Build the tools configuration based on config and defaults
   */
  private buildToolsConfig(config: OpenCodeSDKConfig, includeDefaults = true): OpenCodeToolConfig {
    const configuredTools = config.tools;
    if (
      configuredTools !== undefined &&
      (!configuredTools ||
        typeof configuredTools !== 'object' ||
        Array.isArray(configuredTools) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(configuredTools)))
    ) {
      throw new Error('OpenCode tools must be an object mapping tool names to booleans');
    }

    const entries = new Map<string, boolean>();
    if (includeDefaults) {
      // OpenCode permissions use last-match-wins. A wildcard deny keeps future,
      // plugin, and MCP tools disabled unless the user explicitly enables them.
      entries.set('*', false);
      if (config.working_dir) {
        for (const tool of FS_READONLY_TOOLS) {
          entries.set(tool, true);
        }
      }
    }

    let editPermission: boolean | undefined;
    for (const [tool, enabled] of Object.entries(configuredTools ?? {})) {
      if (enabled === undefined) {
        continue;
      }
      if (typeof enabled !== 'boolean') {
        throw new Error(`OpenCode tools.${tool} must be a boolean`);
      }
      if (!tool.trim()) {
        throw new Error('OpenCode tool names must not be empty');
      }
      if (EDIT_TOOL_ALIASES.has(tool)) {
        if (editPermission !== undefined && editPermission !== enabled) {
          throw new Error(
            'OpenCode tools edit, write, patch, and apply_patch share one permission and cannot conflict',
          );
        }
        editPermission = enabled;
        continue;
      }
      entries.set(tool, enabled);
    }
    if (editPermission !== undefined) {
      entries.set('edit', editPermission);
    }

    return Object.fromEntries(entries);
  }

  private buildEffectiveToolsConfig(config: OpenCodeSDKConfig): OpenCodeToolConfig {
    const customAgent = config.agent ? undefined : config.custom_agent;
    const tools = new Map<string, boolean>();
    for (const [tool, enabled] of Object.entries(this.buildToolsConfig(config))) {
      if (enabled !== undefined) {
        tools.set(tool, enabled);
      }
    }
    for (const [tool, enabled] of Object.entries(
      this.buildToolsConfig({ ...config, tools: customAgent?.tools }, false),
    )) {
      if (enabled !== undefined) {
        tools.delete(tool);
        tools.set(tool, enabled);
      }
    }
    return Object.fromEntries(tools);
  }

  private buildConfiguredPermissionRules(config: OpenCodeSDKConfig): OpenCodePermissionRule[] {
    const customAgent = config.agent ? undefined : config.custom_agent;
    return [
      ...(convertPermissionConfigToRuleset(config.permission) ?? []),
      ...(convertPermissionConfigToRuleset(customAgent?.permission) ?? []),
    ];
  }

  private buildQuery(
    config: OpenCodeSDKConfig,
    workingDir: string | undefined,
  ): OpenCodeSessionQuery | undefined {
    const query: OpenCodeSessionQuery = {};

    if (config.working_dir && workingDir) {
      query.directory = workingDir;
    }
    if (config.workspace) {
      query.workspace = config.workspace;
    }

    return Object.keys(query).length > 0 ? query : undefined;
  }

  // Shared by buildSessionKey and the response cache key so they cannot drift.
  // Includes anything that changes which conversation history or model behavior
  // the server applies for a prompt.
  private historyAffectingInputs(config: OpenCodeSDKConfig): Record<string, unknown> {
    return {
      provider_id: config.provider_id,
      model: config.model,
      baseUrl: getCacheSafeOpenCodeBaseUrl(config.baseUrl),
      tools: this.buildToolsConfig(config),
      permission: config.permission,
      agent: config.agent,
      custom_agent: config.custom_agent,
      workspace: config.workspace,
      format: config.format,
      variant: config.variant,
      session_id: config.session_id,
      toolPolicyContractVersion: 2,
      parent_session_id: config.parent_session_id,
      credentialScope: this.getCredentialCacheScope(config),
      apiVersion: this.opencodeModule?.apiVersion,
    };
  }

  private buildSessionKey(config: OpenCodeSDKConfig, workingDir: string | undefined): string {
    return generateCacheKey('opencode:sdk:session', {
      ...this.historyAffectingInputs(config),
      workingDir: config.working_dir ? workingDir : undefined,
      mcp: config.mcp,
    });
  }

  // Use the same overrides, empty values and Windows aliases for preflight and launch.
  private getServerEnvironment() {
    const serverEnv: Record<string, string | undefined> = Object.create(null);
    const aliases = os.platform() === 'win32' ? new Map<string, string>() : undefined;
    const envKey = (key: string) => aliases?.get(key.toUpperCase()) ?? key;
    for (const source of [getProcessEnv(), this.env]) {
      if (!source) {
        continue;
      }
      const keys = Object.keys(source);
      // On Windows preserve the first spelling and resolve provider aliases deterministically.
      for (const key of aliases && source === this.env ? keys.sort() : keys) {
        const value = source[key];
        if (value !== undefined) {
          const name = envKey(key);
          aliases?.set(key.toUpperCase(), name);
          serverEnv[name] = value;
        }
      }
    }
    return { serverEnv, envKey };
  }

  /** An undefined value removes a variable while the server starts. */
  private buildServerEnv(
    config: OpenCodeSDKConfig,
    traceparent?: string,
  ): Record<string, string | undefined> {
    const { serverEnv, envKey } = this.getServerEnvironment();
    if (config.log_level?.toUpperCase() === 'DEBUG' || isDebugMode()) {
      const debugKey = envKey('DEBUG');
      serverEnv[debugKey] = serverEnv[debugKey] || 'opencode:*';
      logger.debug('[OpenCode SDK] Debug mode enabled, synced from promptfoo log level');
    }

    const pathKey = envKey('PATH');
    const homeDir = os.homedir();
    const opencodeBinPath = path.join(homeDir, '.opencode', 'bin');
    if (!serverEnv[pathKey]?.split(path.delimiter).includes(opencodeBinPath)) {
      serverEnv[pathKey] = [opencodeBinPath, serverEnv[pathKey]]
        .filter(Boolean)
        .join(path.delimiter);
      logger.debug(`Added ${opencodeBinPath} to PATH for OpenCode CLI`);
    }

    const traceparentKey = envKey(OPENCODE_TRACEPARENT_ENV);
    // Restart mode owns the trace context; otherwise preserve an ambient value.
    if (config.restart_server_per_call) {
      serverEnv[traceparentKey] = isValidTraceparent(traceparent) ? traceparent : undefined;
    } else if (isValidTraceparent(traceparent) && !serverEnv[traceparentKey]) {
      serverEnv[traceparentKey] = traceparent;
    }

    if (assertIsolatedWorkingDir(config)) {
      clearRepositoryEnv(serverEnv);
    }
    return serverEnv;
  }

  private buildServerConfig(config: OpenCodeSDKConfig): Record<string, unknown> {
    const serverConfig: Record<string, unknown> = {};

    const logLevel = config.log_level?.toUpperCase();
    if (logLevel && logLevel !== 'OFF') {
      serverConfig.logLevel = logLevel;
    }

    if (config.mcp && Object.keys(config.mcp).length > 0) {
      serverConfig.mcp = config.mcp;
      logger.debug(`[OpenCode SDK] Configuring MCP servers: ${Object.keys(config.mcp).join(', ')}`);
    }

    if (config.custom_agent) {
      serverConfig.agent = {
        custom: {
          description: config.custom_agent.description,
          model: config.custom_agent.model,
          temperature: config.custom_agent.temperature,
          top_p: config.custom_agent.top_p,
          tools:
            config.custom_agent.tools === undefined
              ? undefined
              : this.buildToolsConfig({ ...config, tools: config.custom_agent.tools }, false),
          permission: config.custom_agent.permission,
          prompt: config.custom_agent.prompt,
          mode: config.custom_agent.mode ?? 'primary',
          maxSteps: config.custom_agent.steps ?? config.custom_agent.maxSteps,
          color: config.custom_agent.color,
          disable: config.custom_agent.disable,
          hidden: config.custom_agent.hidden,
        },
      };
      logger.debug(`[OpenCode SDK] Configuring custom agent: ${config.custom_agent.description}`);
    }

    if (config.permission) {
      serverConfig.permission = config.permission;
      logger.debug('[OpenCode SDK] Configuring global permissions');
    }

    const toolsConfig = this.buildToolsConfig(config);
    if (toolsConfig) {
      serverConfig.tools = toolsConfig;
    }

    if (config.provider_id && config.apiKey) {
      serverConfig.provider = {
        [config.provider_id]: {
          options: {
            apiKey: config.apiKey,
          },
        },
      };
      logger.debug(`[OpenCode SDK] Injecting provider apiKey for ${config.provider_id}`);
    }

    return serverConfig;
  }

  private warnOnIgnoredBaseUrlConfig(config: OpenCodeSDKConfig): void {
    if (!config.baseUrl) {
      return;
    }

    const ignoredSettings = [
      config.hostname === undefined ? undefined : 'hostname',
      config.port === undefined ? undefined : 'port',
      config.timeout === undefined ? undefined : 'timeout',
      config.log_level === undefined ? undefined : 'log_level',
      config.mcp ? 'mcp' : undefined,
      config.custom_agent ? 'custom_agent' : undefined,
      config.apiKey ? 'apiKey' : undefined,
    ].filter(Boolean);

    if (ignoredSettings.length > 0) {
      logger.warn(
        `[OpenCode SDK] baseUrl uses an existing OpenCode server. These config keys are ignored unless that server is preconfigured: ${ignoredSettings.join(', ')}`,
      );
    }
  }

  private buildDeleteSessionParameters(session: OpenCodeSessionHandle): Record<string, unknown> {
    if (!this.opencodeModule) {
      throw new Error('OpenCode SDK module is not loaded');
    }

    return this.opencodeModule.apiVersion === 'v2'
      ? getV2SessionParameters(session)
      : { path: getV1SessionPath(session), query: session.query };
  }

  private async deleteSession(session: OpenCodeSessionHandle | undefined): Promise<void> {
    if (!session || !this.client) {
      return;
    }

    if (this.opencodeModule?.apiVersion === 'v2') {
      const v2Session = this.client.v2?.session;
      if (!v2Session) {
        return;
      }
      if (v2Session.delete) {
        await v2Session.delete({ sessionID: session.id });
        return;
      }
      // The v2 generated client omits session.remove even though the server exposes
      // DELETE /api/session/{id}. Use the underlying request client directly.
      if (v2Session.client?.delete) {
        await v2Session.client.delete({
          url: '/api/session/{sessionID}',
          path: { sessionID: session.id },
        });
      }
      return;
    }

    await this.client.session?.delete?.(this.buildDeleteSessionParameters(session));
  }

  private buildAbortSessionParameters(sessionId: string): Record<string, unknown> {
    return {
      sessionID: sessionId,
    };
  }

  /**
   * Add a session to the cache with LRU eviction
   */
  private addSession(cacheKey: string, session: OpenCodeSessionHandle): void {
    // Remove oldest sessions if we've hit the limit
    while (this.sessions.size >= MAX_SESSIONS && this.sessionOrder.length > 0) {
      const oldestKey = this.sessionOrder.shift();
      if (oldestKey) {
        const oldSession = this.sessions.get(oldestKey);
        this.sessions.delete(oldestKey);
        // Best-effort cleanup of old session
        if (oldSession) {
          this.deleteSession(oldSession).catch((err) => {
            logger.debug(`Failed to delete evicted session ${oldSession.id}: ${err}`);
          });
        }
      }
    }
    this.sessions.set(cacheKey, session);
    this.sessionOrder.push(cacheKey);
  }

  private assertServerWorkspace(config: OpenCodeSDKConfig, inIsolatedWorkspace: boolean): void {
    // A reused server must not retain repository selectors from an earlier call.
    if (
      inIsolatedWorkspace &&
      !config.baseUrl &&
      (this.serverHasRepositoryEnv || hasRepositoryEnv(process.env))
    ) {
      throw new Error(
        'copy_working_dir cannot isolate OpenCode while its server inherits Git repository ' +
          'selectors such as GIT_DIR, GIT_WORK_TREE, or GIT_INDEX_FILE. The OpenCode SDK does ' +
          'not support replacing that environment. Unset repository-selecting Git variables ' +
          'before starting the provider.',
      );
    }
  }

  private prepareCall(context?: CallApiContextParams): OpenCodePreparedCall {
    const config: OpenCodeSDKConfig = {
      ...this.config,
      ...context?.prompt?.config,
    };
    const inIsolatedWorkspace = assertIsolatedWorkingDir(config);
    this.assertServerWorkspace(config, inIsolatedWorkspace);

    if (config.apiKey !== this.config.apiKey) {
      throw new Error(
        'OpenCode SDK apiKey is provider-level configuration and cannot be overridden per prompt',
      );
    }
    if (config.baseUrl !== this.config.baseUrl) {
      throw new Error(
        'OpenCode SDK baseUrl is provider-level configuration and cannot be overridden per prompt',
      );
    }

    if (Boolean(config.restart_server_per_call) !== Boolean(this.config.restart_server_per_call)) {
      throw new Error(
        'OpenCode SDK restart_server_per_call is provider-level configuration and cannot be overridden per prompt',
      );
    }

    if (config.workspace && !config.baseUrl && !config.working_dir) {
      throw new Error('OpenCode SDK workspace support requires either baseUrl or working_dir');
    }

    this.validateTraceRestartConfiguration(config);
    if (!config.baseUrl) {
      validateLaunchArguments(config);
    }

    if (config.apiKey && !config.provider_id && !config.baseUrl) {
      logger.warn(
        '[OpenCode SDK] apiKey is set without provider_id. Prefer setting provider_id so promptfoo can wire the credential into the spawned OpenCode server.',
      );
    }

    this.warnOnIgnoredBaseUrlConfig(config);

    if (config.working_dir) {
      const workingDir =
        resolveAgenticWorkingDir(config.working_dir, cliState.basePath) ?? process.cwd();

      let stats: fs.Stats;
      try {
        stats = fs.statSync(workingDir);
      } catch (err: any) {
        throw new Error(
          `Working directory ${config.working_dir} (resolved to ${workingDir}) does not exist or isn't accessible: ${err.message}`,
        );
      }

      if (!stats.isDirectory()) {
        throw new Error(
          `Working directory ${config.working_dir} (resolved to ${workingDir}) is not a directory`,
        );
      }

      return {
        config,
        inIsolatedWorkspace,
        isTempDir: false,
        workingDir,
      };
    }

    return {
      config,
      inIsolatedWorkspace,
      isTempDir: true,
      workingDir: fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-opencode-sdk-')),
    };
  }

  private validateTraceRestartConfiguration(config: OpenCodeSDKConfig): void {
    if (!config.restart_server_per_call) {
      return;
    }

    if (config.baseUrl) {
      throw new Error(
        'OpenCode SDK restart_server_per_call cannot be combined with baseUrl; the provider must own the server.',
      );
    }

    if (config.port !== undefined && config.port !== 0) {
      throw new Error(
        'OpenCode SDK restart_server_per_call requires an automatically assigned port; omit port or set it to 0.',
      );
    }

    const conflicting = [
      config.persist_sessions ? 'persist_sessions' : undefined,
      config.session_id ? 'session_id' : undefined,
      config.parent_session_id ? 'parent_session_id' : undefined,
    ].filter(Boolean);
    if (conflicting.length > 0) {
      throw new Error(
        `OpenCode SDK restart_server_per_call cannot preserve session state with: ${conflicting.join(', ')}.`,
      );
    }
  }

  private async ensureOpenCodeModule(): Promise<LoadedOpenCodeSDKModule> {
    if (this.opencodeModule) {
      return this.opencodeModule;
    }

    // Share concurrent loads and allow a later retry if resolution fails.
    if (!this.opencodeModuleLoad) {
      this.opencodeModuleLoad = loadOpenCodeSDK().catch((err) => {
        this.opencodeModuleLoad = undefined;
        throw err;
      });
    }
    this.opencodeModule = await this.opencodeModuleLoad;
    return this.opencodeModule;
  }

  private async ensureClient(config: OpenCodeSDKConfig, traceparent?: string): Promise<void> {
    const opencodeModule = await this.ensureOpenCodeModule();

    this.validateSessionPolicyConfiguration(config);

    const desiredTraceparent = isValidTraceparent(traceparent) ? traceparent : undefined;
    const restartsPerCall = Boolean(config.restart_server_per_call);

    if (this.client) {
      if (!restartsPerCall || this.activeTraceparent === desiredTraceparent) {
        return;
      }
      logger.debug(
        `[OpenCode SDK] Restarting server to re-parent spans (traceparent ${this.activeTraceparent ?? 'none'} -> ${desiredTraceparent ?? 'none'})`,
      );
      await this.closeServer();
      // Sessions lived on the server we just stopped; their handles are now dangling.
      this.sessions.clear();
      this.sessionOrder = [];
    }
    if (this.clientInitialization !== undefined) {
      return this.clientInitialization;
    }

    const { createOpencodeClient } = opencodeModule;
    let initialization: Promise<void>;
    initialization = (async () => {
      if (config.baseUrl) {
        this.client = createOpencodeClient({
          baseUrl: config.baseUrl,
        });
        return;
      }

      const serverEnv = this.buildServerEnv(config, desiredTraceparent);
      const serverOptions = {
        hostname: config.hostname ?? '127.0.0.1',
        port: config.port ?? 0,
        timeout: config.timeout ?? 30000,
        env: serverEnv,
        config: this.buildServerConfig(config),
        onCleanupError: (error: unknown) =>
          logger.debug('[OpenCode] Failed to clean up the server after a process error', { error }),
      };

      this.serverHasRepositoryEnv = hasRepositoryEnv(serverEnv);
      const server = await startOpenCodeServer(serverOptions);
      // Own the server before client construction, which can fail independently.
      this.server = server;
      const authEnv =
        os.platform() === 'win32'
          ? Object.fromEntries(
              Object.entries(serverEnv).map(([key, value]) => [key.toUpperCase(), value]),
            )
          : serverEnv;
      const password = authEnv.OPENCODE_SERVER_PASSWORD;
      this.client = createOpencodeClient({
        baseUrl: server.url,
        ...(password
          ? {
              headers: {
                Authorization: `Basic ${Buffer.from(`${authEnv.OPENCODE_SERVER_USERNAME ?? 'opencode'}:${password}`).toString('base64')}`,
              },
            }
          : {}),
      });
      this.activeTraceparent = desiredTraceparent;
      logger.debug(`OpenCode server started at ${server.url}`);
    })();
    this.clientInitialization = initialization;
    try {
      await initialization;
    } catch (error) {
      // Initialization may fail after the server starts but before its client is ready.
      await this.closeServer();
      throw error;
    } finally {
      if (this.clientInitialization === initialization) {
        this.clientInitialization = undefined;
      }
      if (!this.server) {
        this.serverHasRepositoryEnv = false;
      }
    }
  }

  private validateSessionPolicyConfiguration(config: OpenCodeSDKConfig): void {
    if (!this.opencodeModule) {
      return;
    }

    const hasPermissionRules = this.buildConfiguredPermissionRules(config).length > 0;
    if (this.opencodeModule.apiVersion === 'v2' && config.session_id && hasPermissionRules) {
      throw new Error(
        'OpenCode SDK v2 explicit session_id resumes cannot safely rebind permission rules; create a new session to change permission.',
      );
    }

    if (this.opencodeModule.apiVersion !== 'v1' || !hasPermissionRules) {
      return;
    }
    const staticPolicyMatches =
      JSON.stringify(this.buildEffectivePermissionRules(config)) ===
      JSON.stringify(this.buildEffectivePermissionRules(this.config));
    if (config.baseUrl || config.session_id || !staticPolicyMatches) {
      throw new Error(
        'OpenCode SDK v1 supports permission rules only for provider-level configuration on sessions started by Promptfoo; use tools for remote, resumed, or per-prompt policies.',
      );
    }
  }

  private async getOrCreateSession(
    config: OpenCodeSDKConfig,
    workingDir: string | undefined,
    abortSignal?: AbortSignal,
  ): Promise<OpenCodeSessionHandle> {
    if (!this.client || !this.opencodeModule) {
      throw new Error('OpenCode SDK client is not initialized');
    }

    const query = this.buildQuery(config, workingDir);
    if (config.session_id) {
      return { id: config.session_id, query, ephemeral: false };
    }

    const sessionCacheKey = this.buildSessionKey(config, workingDir);
    const cached = config.persist_sessions && this.sessions.get(sessionCacheKey);
    if (cached) {
      return { id: cached.id, query, ephemeral: false };
    }

    let createResult: OpenCodeSdkResult<unknown>;
    if (this.opencodeModule.apiVersion === 'v2') {
      await this.waitForV2ModelReady(config, workingDir, abortSignal);
      const v2Session = this.client.v2?.session;
      if (!v2Session) {
        throw new Error('OpenCode SDK v2 session client is not available');
      }
      createResult = await v2Session.create(
        this.buildV2CreateSessionParameters(config, workingDir),
      );
    } else {
      createResult = await this.client.session.create(this.buildCreateSessionParameters(query));
    }

    const createData =
      this.opencodeModule.apiVersion === 'v2'
        ? unwrapOpenCodeV2Result<Record<string, unknown>>(createResult)
        : unwrapOpenCodeResult(createResult);

    const sessionId =
      (createData as { id?: string } | undefined)?.id ??
      (createResult as { id?: string } | undefined)?.id;

    if (!sessionId) {
      throw new Error('Failed to get session ID from OpenCode SDK response');
    }

    const session = { id: sessionId, query, ephemeral: !config.persist_sessions };
    if (!session.ephemeral) {
      this.addSession(sessionCacheKey, session);
    }
    return session;
  }

  private buildPromptBody(config: OpenCodeSDKConfig, prompt: string): Record<string, unknown> {
    if (!this.opencodeModule) {
      throw new Error('OpenCode SDK module is not loaded');
    }

    const promptBody: Record<string, unknown> = {
      parts: [{ type: 'text', text: prompt }],
    };

    if (config.provider_id || config.model) {
      promptBody.model = {
        providerID: config.provider_id ?? '',
        modelID: config.model ?? '',
      };
    }

    if (config.agent) {
      promptBody.agent = config.agent;
    } else if (config.custom_agent) {
      promptBody.agent = 'custom';
    }

    if (config.custom_agent?.prompt) {
      promptBody.system = config.custom_agent.prompt;
    }
    if (config.format) {
      promptBody.format = config.format;
    }
    if (config.variant) {
      promptBody.variant = config.variant;
    }
    // The prompt API atomically replaces boolean tool rules. V1 uses it for
    // every supported call; v2 uses it for explicit resumes because new v2
    // sessions receive the full permission ruleset when they are created.
    if (
      (this.opencodeModule.apiVersion === 'v1' || Boolean(config.session_id)) &&
      this.buildConfiguredPermissionRules(config).length === 0
    ) {
      promptBody.tools = this.buildEffectiveToolsConfig(config);
    }
    return promptBody;
  }

  private buildEffectivePermissionRules(config: OpenCodeSDKConfig): OpenCodePermissionRule[] {
    const customAgent = config.agent ? undefined : config.custom_agent;
    return [
      ...convertToolsConfigToRuleset(this.buildToolsConfig(config)),
      ...(convertPermissionConfigToRuleset(config.permission) ?? []),
      ...convertToolsConfigToRuleset(
        this.buildToolsConfig({ ...config, tools: customAgent?.tools }, false),
      ),
      ...(convertPermissionConfigToRuleset(customAgent?.permission) ?? []),
    ];
  }

  private buildCreateSessionParameters(
    sessionQuery: OpenCodeSessionQuery | undefined,
  ): Record<string, unknown> {
    if (!this.opencodeModule) {
      throw new Error('OpenCode SDK module is not loaded');
    }

    return {
      body: { title: `promptfoo-${Date.now()}` },
      query: sessionQuery,
    };
  }

  private buildV2CreateSessionParameters(
    config: OpenCodeSDKConfig,
    workingDir: string | undefined,
  ): Record<string, unknown> {
    const parameters: Record<string, unknown> = {};

    if (config.agent) {
      parameters.agent = config.agent;
    } else if (config.custom_agent) {
      parameters.agent = 'custom';
    }

    if (config.provider_id || config.model) {
      parameters.model = {
        providerID: config.provider_id ?? '',
        id: config.model ?? '',
        ...(config.variant ? { variant: config.variant } : {}),
      };
    }

    const query = this.buildQuery(config, workingDir);
    if (query) {
      const location: Record<string, string> = {};
      if (query.directory) {
        location.directory = query.directory;
      }
      if (query.workspace) {
        location.workspaceID = query.workspace;
      }
      if (Object.keys(location).length > 0) {
        parameters.location = location;
      }
    }

    // The generated SDK predates these v2 create body fields. Pass them through
    // the client's $body_ prefix mapping so existing tool policies and forks
    // keep working with servers that still accept them.
    parameters.$body_permission = this.buildEffectivePermissionRules(config);
    if (config.parent_session_id) {
      parameters.$body_parentID = config.parent_session_id;
    }

    return parameters;
  }

  private buildV2PromptParameters(
    config: OpenCodeSDKConfig,
    sessionId: string,
    prompt: string,
  ): Record<string, unknown> {
    const parameters: Record<string, unknown> = {
      sessionID: sessionId,
      prompt: { text: prompt },
    };
    // Model, agent and variant are carried by v2 session.create for new
    // sessions, but explicit resumes skip create and still need them. Prompt
    // fields the v2 input cannot express are passed through the client's
    // $body_ prefix mapping for servers that still honor them.
    const promptBody = this.buildPromptBody(config, prompt);
    const forwardedFields = config.session_id
      ? (['model', 'agent', 'system', 'format', 'variant', 'tools'] as const)
      : (['system', 'format', 'tools'] as const);
    for (const field of forwardedFields) {
      if (promptBody[field] !== undefined) {
        parameters[`$body_${field}`] = promptBody[field];
      }
    }
    return parameters;
  }

  private matchesV2Model(
    model: OpenCodeV2Model,
    providerId: string | undefined,
    modelId: string | undefined,
  ): boolean {
    if (providerId && model.providerID !== providerId) {
      return false;
    }
    if (modelId && model.id !== modelId && model.modelID !== modelId) {
      return false;
    }
    return true;
  }

  /**
   * A newly started server answers /api/model with an empty or partial catalog
   * while the Location's plugins settle. Creating a session with a selected
   * model before it appears can fail with provider.no-route, so wait until the
   * catalog contains the requested model (bounded by the startup timeout).
   */
  private async waitForV2ModelReady(
    config: OpenCodeSDKConfig,
    workingDir: string | undefined,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    if (config.baseUrl || (!config.provider_id && !config.model)) {
      return;
    }
    const modelClient = this.client?.v2?.model;
    if (!modelClient) {
      return;
    }

    const location: Record<string, string> = {};
    if (config.working_dir && workingDir) {
      location.directory = workingDir;
    }
    if (config.workspace) {
      location.workspace = config.workspace;
    }
    const listParameters = Object.keys(location).length > 0 ? { location } : undefined;
    const timeoutMs = config.timeout ?? 30000;
    const deadline = Date.now() + timeoutMs;
    let delayMs = 25;

    while (true) {
      if (abortSignal?.aborted) {
        throw Object.assign(new Error('OpenCode SDK call aborted'), { name: 'AbortError' });
      }

      let models: OpenCodeV2Model[] | undefined;
      try {
        const modelResult = await modelClient.list(
          listParameters,
          abortSignal ? { signal: abortSignal } : undefined,
        );
        models = unwrapOpenCodeV2Result<OpenCodeV2Model[]>(modelResult) ?? [];
      } catch (error) {
        if (abortSignal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
          throw Object.assign(new Error('OpenCode SDK call aborted'), { name: 'AbortError' });
        }
        logger.debug('[OpenCode SDK] Could not read /api/model while waiting for model readiness', {
          error,
        });
        return;
      }

      if (
        Array.isArray(models) &&
        models.some((model) => this.matchesV2Model(model, config.provider_id, config.model))
      ) {
        return;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        logger.warn(
          `[OpenCode SDK] Selected model ${[config.provider_id, config.model].filter(Boolean).join('/')} did not appear in /api/model within ${timeoutMs}ms`,
        );
        return;
      }

      await new Promise((resolve) => setTimeout(resolve, Math.min(delayMs, remaining)));
      delayMs = Math.min(delayMs * 2, 250);
    }
  }

  private buildPromptParameters(
    config: OpenCodeSDKConfig,
    prompt: string,
    session: OpenCodeSessionHandle,
  ): Record<string, unknown> {
    if (!this.opencodeModule) {
      throw new Error('OpenCode SDK module is not loaded');
    }

    if (this.opencodeModule.apiVersion === 'v2') {
      return this.buildV2PromptParameters(config, session.id, prompt);
    }

    const promptBody = this.buildPromptBody(config, prompt);
    return {
      path: getV1SessionPath(session),
      body: promptBody,
      query: session.query,
    };
  }

  /**
   * Whether the skill tool can run for this config, so the session-history
   * round trip used for skill tracking can be skipped when it cannot.
   *
   * OpenCode permission rules are last-match-wins for each matching pattern.
   * Since the prospective skill name is unknown here, any non-deny rule means
   * a skill may run and its intermediate history must be inspected.
   */
  private isSkillToolEnabled(config: OpenCodeSDKConfig): boolean {
    const rules = this.buildEffectivePermissionRules(config);
    // A pattern-specific rule only overrides earlier rules for matching skill names.
    // We do not know which skill the model may invoke until after the call, so skip the
    // history fetch only when every rule that could cover `skill` is a denial. Treating
    // the final patterned rule as global loses allowed calls for policies such as
    // { '*': 'allow', 'blocked-skill': 'deny' }.
    return rules.some(
      (rule) => (rule.permission === 'skill' || rule.permission === '*') && rule.action !== 'deny',
    );
  }

  /**
   * Fetches the session message history and returns only the messages that belong
   * to the current prompt, bounded by parentID (start) and assistantMessage.id
   * (end) to prevent skill calls from other prompts bleeding in.
   *
   * Returns an empty array — which makes the caller fall back to the
   * final-message parts — whenever the current prompt cannot be located in the
   * history (a start/end anchor is absent from the response or fetched page).
   * Over-attributing skill calls from earlier or concurrent prompts in a
   * shared session would be worse than missing intermediate-turn calls.
   */
  private async fetchCurrentPromptMessages(
    client: OpenCodeClient,
    session: OpenCodeSessionHandle,
    response: OpenCodeSdkResult<OpenCodePromptResponse>,
    captureTools: boolean,
    abortSignal?: AbortSignal,
  ): Promise<OpenCodeSessionMessage[]> {
    const assistantMessage = unwrapOpenCodeResult(response)?.info;
    const parentId = assistantMessage?.parentID;
    const assistantId = assistantMessage?.id;
    if (!parentId || !assistantId) {
      logger.debug(
        '[OpenCode SDK] Assistant message is missing a history anchor; skipping current prompt history fetch',
      );
      return [];
    }
    const query = captureTools ? { ...session.query, limit: 100 } : session.query;
    const messagesResult = await client.session.messages({
      path: getV1SessionPath(session),
      query,
      ...(abortSignal ? { signal: abortSignal } : {}),
    });

    const messages = unwrapOpenCodeResult(messagesResult) ?? [];
    // Bound the slice with both a start anchor (parentID → user message that
    // triggered this prompt) and an end anchor (assistantMessage.id → the
    // response we just received). Without the end anchor, messages from a
    // concurrent prompt on the same shared session could be included and
    // cause skill-used to pass for the wrong evaluation row.
    const startIndex = messages.findIndex((m) => m.info?.id === parentId);
    if (startIndex === -1) {
      logger.debug(
        `[OpenCode SDK] Parent message ${parentId} not found in ${messages.length} fetched messages; falling back to final-message parts`,
      );
      return [];
    }
    const endIndex = messages.findIndex((m) => m.info?.id === assistantId);
    if (endIndex < startIndex) {
      logger.debug(
        `[OpenCode SDK] Assistant message ${assistantId} not found after its parent in ${messages.length} fetched messages; falling back to final-message parts`,
      );
      return [];
    }
    const relevantMessages = messages.slice(startIndex, endIndex + 1);
    logger.debug(
      `[OpenCode SDK] Fetched ${messages.length} messages, using ${relevantMessages.length} (start=${startIndex} end=${endIndex}) for current prompt grading`,
    );
    return relevantMessages;
  }

  private orderV2Messages(messages: OpenCodeV2SessionMessage[]): OpenCodeV2SessionMessage[] {
    const timestamps = messages.map((message) =>
      typeof message.time?.created === 'number' ? message.time.created : undefined,
    );
    if (timestamps.every((timestamp) => timestamp !== undefined)) {
      return messages
        .map((message, index) => ({ message, index, timestamp: timestamps[index]! }))
        .sort((a, b) => a.timestamp - b.timestamp || a.index - b.index)
        .map(({ message }) => message);
    }
    return messages;
  }

  private convertV2ToolPart(part: OpenCodeV2AssistantContent): OpenCodePromptPart {
    const rawState = isRecord(part.state) ? part.state : undefined;
    const input = rawState && isRecord(rawState.input) ? rawState.input : undefined;
    const metadata: Record<string, unknown> = {};
    if (isRecord(part.metadata)) {
      Object.assign(metadata, part.metadata);
    }
    if (rawState && isRecord(rawState.metadata)) {
      Object.assign(metadata, rawState.metadata);
    }
    if (rawState && isRecord(rawState.structured)) {
      Object.assign(metadata, rawState.structured);
    }
    const toolName =
      typeof part.name === 'string'
        ? part.name
        : typeof part.tool === 'string'
          ? part.tool
          : undefined;
    const callID =
      typeof part.callID === 'string'
        ? part.callID
        : typeof part.id === 'string'
          ? part.id
          : undefined;
    const output = typeof rawState?.output === 'string' ? rawState.output : undefined;
    const rawError = rawState?.error;
    const error =
      typeof rawError === 'string'
        ? rawError
        : isRecord(rawError) && typeof rawError.message === 'string'
          ? rawError.message
          : undefined;
    return {
      type: 'tool',
      ...(callID === undefined ? {} : { callID }),
      ...(toolName === undefined ? {} : { tool: toolName }),
      state: {
        ...(typeof rawState?.status === 'string' ? { status: rawState.status } : {}),
        ...(input === undefined ? {} : { input }),
        ...(output === undefined ? {} : { output }),
        ...(error === undefined ? {} : { error }),
        ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
        ...(rawState && rawState.structured !== undefined
          ? { structured: rawState.structured }
          : {}),
      },
    };
  }

  private convertV2AssistantPart(part: OpenCodeV2AssistantContent): OpenCodePromptPart | undefined {
    if (!isRecord(part) || typeof part.type !== 'string') {
      return undefined;
    }
    if (part.type === 'tool') {
      return this.convertV2ToolPart(part);
    }
    return {
      type: part.type,
      ...(typeof part.text === 'string' ? { text: part.text } : {}),
    };
  }

  private selectV2TurnAssistants(
    messages: OpenCodeV2SessionMessage[],
    admitted: OpenCodeV2SessionInputAdmitted,
  ): { assistants: OpenCodeV2SessionMessage[]; turnMessageCount: number } {
    const ordered = this.orderV2Messages(messages);
    let startIndex = -1;
    if (typeof admitted.id === 'string') {
      startIndex = ordered.findIndex((message) => message.id === admitted.id);
    }
    const anchored = startIndex !== -1;
    if (startIndex === -1) {
      for (let index = ordered.length - 1; index >= 0; index--) {
        if (ordered[index].type === 'user') {
          startIndex = index;
          break;
        }
      }
    }
    if (startIndex === -1) {
      startIndex = 0;
    }

    let endIndex = ordered.length;
    for (let index = startIndex + 1; index < ordered.length; index++) {
      if (ordered[index].type === 'user') {
        endIndex = index;
        break;
      }
    }
    let turn = ordered.slice(startIndex, endIndex);

    // If history was returned newest-first without timestamps and the admitted
    // user message could not be identified, the current turn's assistant
    // messages may precede the selected user message.
    if (!anchored && !turn.some((message) => message.type === 'assistant')) {
      const beforeStart = ordered.slice(0, startIndex);
      if (beforeStart.some((message) => message.type === 'assistant')) {
        turn = [...beforeStart.slice().reverse(), ordered[startIndex]];
      }
    }

    let assistants = turn.filter((message) => message.type === 'assistant');
    if (!anchored && assistants.length === 0) {
      const allAssistants = ordered.filter((message) => message.type === 'assistant');
      if (allAssistants.length > 0) {
        assistants = [allAssistants[allAssistants.length - 1]];
      }
    }
    if (!anchored && assistants.length > 1) {
      // Without the admitted prompt anchor, attributing older assistant tool
      // calls would risk crediting another turn's skills.
      assistants = [assistants[assistants.length - 1]];
    }
    return { assistants, turnMessageCount: turn.length };
  }

  private buildV2PromptResponse(
    admitted: OpenCodeV2SessionInputAdmitted,
    messages: OpenCodeV2SessionMessage[],
    captureTools = false,
  ): { response: OpenCodePromptResponse; history: OpenCodeSessionMessage[] } {
    const { assistants, turnMessageCount } = this.selectV2TurnAssistants(messages, admitted);
    const finalAssistant = assistants[assistants.length - 1];
    if (!finalAssistant) {
      if (captureTools) {
        return { response: { info: {}, parts: [] }, history: [] };
      }
      throw new Error(
        'OpenCode SDK v2 session history did not include an assistant response for the admitted prompt',
      );
    }

    const userId = typeof admitted.id === 'string' && admitted.id ? admitted.id : 'user';
    const history: OpenCodeSessionMessage[] = [{ info: { id: userId, role: 'user' }, parts: [] }];
    for (const assistant of assistants) {
      const assistantParts = (assistant.content ?? [])
        .map((part) => this.convertV2AssistantPart(part))
        .filter((part): part is OpenCodePromptPart => part !== undefined);
      history.push({
        info: {
          ...(typeof assistant.id === 'string' ? { id: assistant.id } : {}),
          role: 'assistant',
          parentID: userId,
        },
        parts: assistantParts,
      });
    }
    const finalParts = history[history.length - 1]?.parts ?? [];
    logger.debug(
      `[OpenCode SDK] Read ${messages.length} v2 session messages, using ${turnMessageCount} current-turn messages and ${assistants.length} assistant messages`,
    );
    return {
      response: {
        info: {
          ...(typeof finalAssistant.id === 'string' ? { id: finalAssistant.id } : {}),
          parentID: userId,
          ...(finalAssistant.tokens === undefined ? {} : { tokens: finalAssistant.tokens }),
          ...(typeof finalAssistant.cost === 'number' ? { cost: finalAssistant.cost } : {}),
          ...(finalAssistant.structured === undefined
            ? {}
            : { structured: finalAssistant.structured }),
        },
        parts: finalParts,
      },
      history,
    };
  }

  private getSessionQueueKey(
    config: OpenCodeSDKConfig,
    workingDir: string | undefined,
  ): string | undefined {
    if (config.session_id) {
      return generateCacheKey('opencode:sdk:explicit-session', { sessionId: config.session_id });
    }
    return config.persist_sessions ? this.buildSessionKey(config, workingDir) : undefined;
  }

  private buildProviderResponse(
    config: OpenCodeSDKConfig,
    response: OpenCodeSdkResult<OpenCodePromptResponse>,
    sessionId: string,
    history: OpenCodeSessionMessage[],
    captureTools: boolean,
  ): ProviderResponse {
    const responseData = unwrapOpenCodeResult(response);
    const assistantMessage = responseData?.info;
    const parts = responseData?.parts ?? [];

    let output = '';
    for (const part of parts) {
      if (part.type === 'text' && part.text) {
        output += (output ? '\n' : '') + part.text;
      }
    }

    if (config.format?.type === 'json_schema') {
      if (assistantMessage?.structured === undefined) {
        output = normalizeStructuredText(output) ?? output;
      } else {
        output = JSON.stringify(assistantMessage.structured);
      }
    }

    const tokens = assistantMessage?.tokens;
    // Prefer full session history when available so skill calls from intermediate
    // turns are captured. OpenCode is multi-turn: the skill tool is typically
    // invoked before the final response, so its tool part is absent from `parts`.
    const allSessionParts = history.flatMap((m) => m.parts ?? []);
    const skillCalls = this.deriveSkillCalls(allSessionParts.length > 0 ? allSessionParts : parts);

    // The final response already carries its own parts in raw. Keep only tool calls
    // from intermediate assistant messages belonging to this prompt.
    const toolCalls = captureTools
      ? history
          .slice(1, -1)
          .filter(
            (m) => m.info?.role === 'assistant' && m.info.parentID === assistantMessage?.parentID,
          )
          .flatMap((m) => m.parts ?? [])
          .flatMap((part) => {
            const state = part.state;
            if (part.type !== 'tool' || !part.tool || !state) {
              return [];
            }
            const exit = state.metadata?.exit;
            return [
              {
                id: part.callID,
                name: part.tool,
                input: state.input,
                output: state.output ?? state.error,
                is_error: state.status === 'error' || (typeof exit === 'number' && exit !== 0),
                status: state.status,
                exitCode: typeof exit === 'number' ? exit : undefined,
              },
            ];
          })
      : [];

    return {
      output,
      tokenUsage: buildOpenCodeTokenUsage(tokens),
      ...(assistantMessage?.cost === undefined ? {} : { cost: assistantMessage.cost }),
      raw: JSON.stringify(response),
      sessionId,
      ...(skillCalls.length || captureTools
        ? {
            metadata: {
              ...(skillCalls.length && { skillCalls }),
              ...(toolCalls.length && { toolCalls }),
              ...(captureTools && {
                codingAgentToolHistory: history.length ? 'complete' : 'unavailable',
              }),
            },
          }
        : {}),
    };
  }

  private deriveSkillCalls(parts: OpenCodePromptPart[]): SkillCallEntry[] {
    return parts.flatMap((part) => {
      if (part.type !== 'tool' || part.tool !== 'skill') {
        return [];
      }

      const input = isRecord(part.state?.input) ? part.state.input : undefined;
      const metadata: Record<string, unknown> = {
        ...(isRecord(part.state?.metadata) ? part.state.metadata : {}),
        ...(isRecord(part.state?.structured) ? part.state.structured : {}),
      };
      const skillName =
        (typeof input?.name === 'string' && input.name.trim()) ||
        (typeof metadata.name === 'string' && metadata.name.trim()) ||
        (typeof input?.id === 'string' && input.id.trim()) ||
        '';
      if (!skillName) {
        return [];
      }

      const skillDir =
        (typeof metadata.dir === 'string' && metadata.dir.trim()) ||
        (typeof metadata.directory === 'string' && metadata.directory.trim()) ||
        '';

      return [
        {
          name: skillName,
          input: part.state?.input,
          ...(skillDir ? { path: path.join(skillDir, 'SKILL.md') } : {}),
          source: 'tool',
          ...(part.state?.status === 'error' ? { is_error: true } : {}),
        },
      ];
    });
  }

  private handleCallError(error: unknown, callOptions?: CallApiOptionsParams): ProviderResponse {
    const isAbort =
      (error instanceof Error && error.name === 'AbortError') || callOptions?.abortSignal?.aborted;

    if (isAbort) {
      logger.warn('OpenCode SDK call aborted');
      return { error: 'OpenCode SDK call aborted' };
    }

    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ENOENT' &&
      'message' in error &&
      typeof error.message === 'string' &&
      error.message.includes('opencode')
    ) {
      const cliError = dedent`The OpenCode CLI is required but not installed.

        The OpenCode SDK requires the 'opencode' CLI to be installed and available in your PATH.

        See https://opencode.ai/docs/ for installation options.`;
      logger.error(cliError);
      return { error: cliError };
    }

    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error('Error calling OpenCode SDK', { error });
    return {
      error: `Error calling OpenCode SDK: ${errorMessage}`,
    };
  }

  private async executeV2Prompt(
    client: OpenCodeClient,
    config: OpenCodeSDKConfig,
    session: OpenCodeSessionHandle,
    promptOptions: Record<string, unknown>,
    abortSignal: AbortSignal | undefined,
    captureTools: boolean,
  ): Promise<ProviderResponse> {
    const v2Session = client.v2?.session;
    if (!v2Session) {
      throw new Error('OpenCode SDK v2 session client is not available');
    }
    const requestOptions = abortSignal ? { signal: abortSignal } : undefined;
    let abortListener: (() => void) | undefined;
    let abortRequest: Promise<unknown> | undefined;

    try {
      // If the caller aborts while the asynchronous v2 turn is running, ask
      // the server to interrupt it instead of waiting for it to finish.
      if (abortSignal && v2Session.interrupt) {
        const abortParams = this.buildAbortSessionParameters(session.id);
        abortListener = () => {
          abortRequest = v2Session.interrupt?.(abortParams).catch((err) => {
            logger.debug(`[OpenCode SDK] Failed to interrupt session ${session.id}: ${err}`);
          });
        };
        abortSignal.addEventListener('abort', abortListener, { once: true });
      }

      const promptResult = await v2Session.prompt(promptOptions, requestOptions);
      const admitted = unwrapOpenCodeV2Result<OpenCodeV2SessionInputAdmitted>(promptResult);
      if (!admitted) {
        throw new Error('Failed to get admitted prompt from OpenCode SDK v2 response');
      }
      logger.debug('[OpenCode SDK] Prompt admitted', { admitted });
      if (abortSignal?.aborted) {
        return { error: 'OpenCode SDK call aborted' };
      }

      const waitResult = await v2Session.wait({ sessionID: session.id }, requestOptions);
      throwOpenCodeResultError(waitResult);

      // The turn finished, so an abort from here on must not interrupt it.
      if (abortListener && abortSignal) {
        abortSignal.removeEventListener('abort', abortListener);
        abortListener = undefined;
      }
      if (abortSignal?.aborted) {
        return { error: 'OpenCode SDK call aborted' };
      }

      let messages: OpenCodeV2SessionMessage[] = [];
      try {
        const historyResult = await v2Session.messages(
          {
            sessionID: session.id,
            ...(captureTools ? { limit: 100 } : {}),
          },
          requestOptions,
        );
        messages = unwrapOpenCodeV2Result<OpenCodeV2SessionMessage[]>(historyResult) ?? [];
      } catch (error) {
        if (abortSignal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
          throw error;
        }
        if (!captureTools) {
          throw error;
        }
        logger.debug(
          '[OpenCode SDK] Could not fetch v2 session history for coding-agent assertions',
          {
            error,
          },
        );
        return this.buildProviderResponse(
          config,
          { info: {}, parts: [] },
          session.id,
          [],
          captureTools,
        );
      }
      if (abortSignal?.aborted) {
        return { error: 'OpenCode SDK call aborted' };
      }
      const normalized = this.buildV2PromptResponse(admitted, messages, captureTools);
      return this.buildProviderResponse(
        config,
        normalized.response,
        session.id,
        normalized.history,
        captureTools,
      );
    } finally {
      if (abortListener && abortSignal) {
        abortSignal.removeEventListener('abort', abortListener);
      }
      if (abortRequest) {
        await abortRequest.catch(() => undefined);
      }
    }
  }

  private async executeV1Prompt(
    client: OpenCodeClient,
    config: OpenCodeSDKConfig,
    session: OpenCodeSessionHandle,
    promptOptions: Record<string, unknown>,
    abortSignal: AbortSignal | undefined,
    captureTools: boolean,
  ): Promise<ProviderResponse> {
    const response = await client.session.prompt(promptOptions);
    logger.debug(`OpenCode SDK response received`);
    if (abortSignal?.aborted) {
      return { error: 'OpenCode SDK call aborted' };
    }

    // Intermediate tool results are absent from OpenCode's final prompt response.
    let history: OpenCodeSessionMessage[] = [];
    if (captureTools || this.isSkillToolEnabled(config)) {
      try {
        history = await this.fetchCurrentPromptMessages(
          client,
          session,
          response,
          captureTools,
          abortSignal,
        );
      } catch (e) {
        logger.debug(`[OpenCode SDK] Could not fetch current prompt history: ${e}`);
      }
      if (abortSignal?.aborted) {
        return { error: 'OpenCode SDK call aborted' };
      }
    }

    return this.buildProviderResponse(config, response, session.id, history, captureTools);
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    callOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const { config, inIsolatedWorkspace, isTempDir, workingDir } = this.prepareCall(context);
    const perCallTracing = Boolean(config.restart_server_per_call);
    const test: AtomicTestCase | undefined = context?.test;
    const captureTools = hasCodingAgentAssertion(test?.assert);

    try {
      this.buildEffectivePermissionRules(config);
      await this.ensureOpenCodeModule();
      this.validateSessionPolicyConfiguration(config);

      if (config.enable_streaming && !this.streamingWarningEmitted) {
        this.streamingWarningEmitted = true;
        logger.warn(
          '[OpenCode SDK] enable_streaming is currently a no-op for this provider; the prompt will run to completion before returning.',
        );
      }

      if (
        perCallTracing &&
        !isValidTraceparent(context?.traceparent) &&
        !this.missingTraceparentWarningEmitted
      ) {
        this.missingTraceparentWarningEmitted = true;
        logger.warn(
          '[OpenCode SDK] restart_server_per_call has no valid trace context. Enable tracing.enabled to correlate spans; calls remain serialized and uncached.',
        );
      }

      const mcpConfig = config.mcp && Object.keys(config.mcp).length > 0 ? config.mcp : undefined;
      const statefulSession = Boolean(config.session_id || config.persist_sessions);
      const hasPermissionRules = this.buildConfiguredPermissionRules(config).length > 0;
      const sensitiveMcpConfig = openCodeMcpContainsCacheSensitiveData(mcpConfig);
      const sensitiveBaseUrl = openCodeBaseUrlContainsCacheSensitiveData(config.baseUrl);
      // Cached responses cannot emit spans for the current request.
      const cacheResult =
        inIsolatedWorkspace ||
        statefulSession ||
        hasPermissionRules ||
        sensitiveMcpConfig ||
        sensitiveBaseUrl ||
        perCallTracing
          ? undefined
          : await initializeAgenticCache(
              {
                cacheKeyPrefix: captureTools ? 'opencode:sdk:coding-agent' : 'opencode:sdk',
                workingDir: config.working_dir ? workingDir : undefined,
                bustCache: context?.bustCache,
                mcp: mcpConfig,
                cacheMcp: config.cache_mcp,
              },
              {
                prompt,
                ...this.historyAffectingInputs(config),
              },
            );

      const cachedResponse = await getCachedResponse(cacheResult, 'OpenCode SDK');
      if (cachedResponse) {
        return cachedResponse;
      }

      if (callOptions?.abortSignal?.aborted) {
        return { error: 'OpenCode SDK call aborted before it started' };
      }

      // Protect server replacement for the full session lifecycle.
      const sessionQueueKey = perCallTracing
        ? SERVER_LIFECYCLE_QUEUE_KEY
        : this.getSessionQueueKey(config, workingDir);
      return await this.sessionQueues.run(sessionQueueKey, callOptions?.abortSignal, async () => {
        let session: OpenCodeSessionHandle | undefined;
        try {
          await this.ensureClient(config, context?.traceparent);
          this.assertServerWorkspace(config, inIsolatedWorkspace);
          session = await this.getOrCreateSession(config, workingDir, callOptions?.abortSignal);

          if (callOptions?.abortSignal?.aborted) {
            return { error: 'OpenCode SDK call aborted before it started' };
          }

          const promptOptions = this.buildPromptParameters(config, prompt, session);
          logger.debug(`OpenCode SDK prompt options:`, promptOptions);

          const client = this.client;
          if (!client) {
            throw new Error('OpenCode SDK client is not initialized');
          }

          const providerResponse =
            this.opencodeModule?.apiVersion === 'v2'
              ? await this.executeV2Prompt(
                  client,
                  config,
                  session,
                  promptOptions,
                  callOptions?.abortSignal,
                  captureTools,
                )
              : await this.executeV1Prompt(
                  client,
                  config,
                  session,
                  promptOptions,
                  callOptions?.abortSignal,
                  captureTools,
                );

          if (providerResponse.error) {
            return providerResponse;
          }
          if (providerResponse.metadata?.codingAgentToolHistory !== 'unavailable') {
            await cacheResponse(cacheResult, providerResponse, 'OpenCode SDK');
          }

          logger.debug(`OpenCode SDK response: ${providerResponse.output.slice(0, 100)}...`);
          return providerResponse;
        } finally {
          if (session?.ephemeral) {
            try {
              await this.deleteSession(session);
            } catch (err) {
              logger.debug(`Failed to delete non-persistent session ${session.id}: ${err}`);
            }
          }
        }
      });
    } catch (error) {
      return this.handleCallError(error, callOptions);
    } finally {
      // Clean up temp directory
      if (isTempDir && workingDir) {
        await fsPromises.rm(workingDir, { recursive: true, force: true });
      }
    }
  }
}
