import { randomUUID } from 'node:crypto';
import { isIPv4 } from 'node:net';

import { getCache, isCacheEnabled } from '../cache';
import logger from '../logger';
import { sha256 } from '../util/createHash';
import { formatRateLimitErrorMessage, HttpRateLimitError } from '../util/fetch/errors';
import { fetchWithRetries, sleepWithAbort } from '../util/fetch/index';
import { readWithResponseDeadline } from '../util/fetch/responseDeadline';
import { isSecretField, looksLikeSecret } from '../util/sanitizer';
import { resolveProviderApiKey } from './credentials';
import { resolveProviderEnv } from './env';
import {
  getRequestTimeoutMs,
  shouldBustProviderCache,
  throwIfAborted,
  withResponseCacheMetadata,
} from './shared';
import { isVideoCacheReferenceUrlSafe } from './video/utils';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderOptions,
  ProviderResponse,
} from '../types/providers';

const DEFAULT_API_BASE_URL = 'https://api.sparkray.ai';
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const MIN_POLL_INTERVAL_MS = 1;
const MAX_POLL_INTERVAL_MS = 60_000;
const MIN_TIMEOUT_MS = 1;
const MAX_TIMEOUT_MS = 24 * 60 * 60_000;
const NANOS_PER_USD = 1_000_000_000n;
const WIRE_DECIMAL = /^\d+(?:\.\d{1,9})?$/;

const TERMINAL_STATES = new Set(['succeeded', 'failed', 'expired', 'canceled']);
const KNOWN_STATES = new Set(['queued', 'running', ...TERMINAL_STATES]);

const OUTPUT_LIST_KEYS = [
  'assets',
  'images',
  'videos',
  'audios',
  'outputs',
  'files',
  'resultUrls',
  'urls',
  'data',
] as const;

const TEXT_OUTPUT_KEYS = ['text', 'content', 'transcript', 'output', 'result'] as const;

const SENSITIVE_INPUT_KEY_PATTERN =
  /(?:^|_|-)(?:token|secret|password|authorization|auth|api[_-]?key|signature|sig|credential)(?:$|_|-)/i;

const SAFE_ERROR_CODE_PATTERN = /^[a-z0-9_.-]{1,64}$/i;

export interface SparkRayConfig {
  apiKey?: string;
  apiKeyEnvar?: string;
  apiBaseUrl?: string;
  model?: string;
  input?: Record<string, unknown>;
  promptField?: string;
  quoteFirst?: boolean;
  maxCostUsd?: string | number;
  pollIntervalMs?: number;
  timeoutMs?: number;
  webhookUrl?: string;
  cacheNamespace?: string;
}

interface SparkRayOutputFile {
  key?: string;
  url?: string;
  expiresAt?: string;
  mime?: string;
  role?: string;
  width?: number;
  height?: number;
}

interface ParsedUsd {
  text: string;
  nanos: bigint;
}

interface QuoteCheck {
  amountUsd: string;
  worstCaseUsd: string;
  worstCaseNanos: bigint;
}

interface NormalizedTaskRecord {
  taskId: string;
  model: string;
  state: string;
  cost?: string;
  settled?: boolean;
  errorCode?: string;
  output?: unknown;
}

interface CachedTaskResult {
  output: string;
  raw?: unknown;
  cost?: number;
  metadata: Record<string, unknown>;
  expiresAtMs?: number;
}

interface ResolvedRequest {
  origin: string;
  input: Record<string, unknown>;
  quoteFirst: boolean;
  maxCostLimit?: ParsedUsd;
  pollIntervalMs: number;
  timeoutMs: number;
  webhookUrl?: string;
}

interface ActiveTaskRef {
  taskId?: string;
  state?: string;
}

interface CallExecutionContext {
  deadline: number;
  timeoutMs: number;
  callerSignal?: AbortSignal;
  deadlineSignal: AbortSignal;
  effectiveSignal: AbortSignal;
}

type ErrorResponse = ProviderResponse & { error: string };

class TaskDeadlineTimeoutError extends Error {
  constructor() {
    super('SparkRay task request timed out.');
    this.name = 'TaskDeadlineTimeoutError';
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isLoopbackOrInternal(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '::1' ||
    (isIPv4(normalized) && normalized.startsWith('127.')) ||
    normalized.endsWith('.internal')
  );
}

function normalizeOrigin(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && isLoopbackOrInternal(url.hostname))
  ) {
    return undefined;
  }
  if (url.username || url.password || url.search || url.hash) {
    return undefined;
  }
  return url
    .toString()
    .replace(/\/+$/, '')
    .replace(/\/(?:api\/)?v1$/, '');
}

function isValidWebhookUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !isLoopbackOrInternal(url.hostname)
  );
}

function parseWireDecimalNanos(value: string): bigint | undefined {
  if (!WIRE_DECIMAL.test(value)) {
    return undefined;
  }
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * NANOS_PER_USD + BigInt(fraction.padEnd(9, '0'));
}

function parsePositiveUsd(value: unknown): ParsedUsd | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const nanos = parseWireDecimalNanos(trimmed);
    return nanos !== undefined && nanos > 0n ? { text: trimmed, nanos } : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const direct = String(value);
    const text = WIRE_DECIMAL.test(direct) ? direct : value.toFixed(9).replace(/\.?0+$/, '');
    const nanos = parseWireDecimalNanos(text);
    return nanos !== undefined && nanos > 0n ? { text, nanos } : undefined;
  }
  return undefined;
}

function parseNonNegativeCostNumber(value: unknown): number | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!WIRE_DECIMAL.test(trimmed)) {
      return undefined;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value;
  }
  return undefined;
}

function evaluateQuotePayload(raw: unknown): QuoteCheck | { error: string } {
  if (!isPlainObject(raw)) {
    return { error: 'SparkRay returned a malformed quote response.' };
  }
  if (raw.code !== 200 || !isPlainObject(raw.data)) {
    return { error: 'SparkRay quote did not return a usable estimate.' };
  }
  const data = raw.data;
  if (data.currency !== undefined && data.currency !== 'USD') {
    return { error: 'SparkRay quote returned an unsupported currency.' };
  }
  const rawAmount = optionalString(data.amountUsd) ?? optionalString(data.amount);
  if (!rawAmount) {
    return { error: 'SparkRay quote did not return a usable USD amount.' };
  }
  const amountNanos = parseWireDecimalNanos(rawAmount);
  if (amountNanos === undefined || amountNanos <= 0n) {
    return { error: 'SparkRay quote returned an invalid USD amount.' };
  }

  let worstCaseNanos = amountNanos;
  let worstCaseUsd = rawAmount;
  if (data.maxAmountUsd !== undefined && data.maxAmountUsd !== null && data.maxAmountUsd !== '') {
    if (typeof data.maxAmountUsd !== 'string') {
      return { error: 'SparkRay quote returned an invalid maximum USD amount.' };
    }
    const maxNanos = parseWireDecimalNanos(data.maxAmountUsd);
    if (maxNanos === undefined || maxNanos <= 0n) {
      return { error: 'SparkRay quote returned an invalid maximum USD amount.' };
    }
    if (maxNanos > worstCaseNanos) {
      worstCaseNanos = maxNanos;
      worstCaseUsd = data.maxAmountUsd;
    }
  }

  return { amountUsd: rawAmount, worstCaseUsd, worstCaseNanos };
}

function normalizeTaskRecord(raw: unknown): NormalizedTaskRecord | undefined {
  if (!isPlainObject(raw)) {
    return undefined;
  }
  const taskId = optionalString(raw.taskId) ?? optionalString(raw.id);
  const state = optionalString(raw.state);
  if (!taskId || !state || !KNOWN_STATES.has(state)) {
    return undefined;
  }
  const cost = optionalString(raw.cost);
  const errorCode = optionalString(raw.errorCode);
  return {
    taskId,
    model: optionalString(raw.model) ?? '',
    state,
    ...(cost === undefined ? {} : { cost }),
    ...(typeof raw.settled === 'boolean' ? { settled: raw.settled } : {}),
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(raw.output === undefined || raw.output === null ? {} : { output: raw.output }),
  };
}

function parseOutputFile(entry: unknown): SparkRayOutputFile | undefined {
  if (typeof entry === 'string') {
    return entry.length > 0 ? { url: entry } : undefined;
  }
  if (!isPlainObject(entry)) {
    return undefined;
  }
  const file: SparkRayOutputFile = {};
  const key = optionalString(entry.key);
  const url = optionalString(entry.url) ?? optionalString(entry.uri) ?? optionalString(entry.href);
  const expiresAt = optionalString(entry.expiresAt);
  const mime = optionalString(entry.mime);
  const role = optionalString(entry.role);
  if (key) {
    file.key = key;
  }
  if (url) {
    file.url = url;
  }
  if (expiresAt) {
    file.expiresAt = expiresAt;
  }
  if (mime) {
    file.mime = mime;
  }
  if (role) {
    file.role = role;
  }
  if (typeof entry.width === 'number' && Number.isFinite(entry.width)) {
    file.width = entry.width;
  }
  if (typeof entry.height === 'number' && Number.isFinite(entry.height)) {
    file.height = entry.height;
  }
  return file.url || file.key ? file : undefined;
}

function collectOutputFiles(rawOutput: unknown): SparkRayOutputFile[] {
  if (Array.isArray(rawOutput)) {
    return rawOutput
      .map(parseOutputFile)
      .filter((file): file is SparkRayOutputFile => file !== undefined);
  }
  if (!isPlainObject(rawOutput)) {
    return [];
  }
  for (const listKey of OUTPUT_LIST_KEYS) {
    const list = rawOutput[listKey];
    if (!Array.isArray(list)) {
      continue;
    }
    const files = list
      .map(parseOutputFile)
      .filter((file): file is SparkRayOutputFile => file !== undefined);
    if (files.length > 0) {
      return files;
    }
  }
  const single = parseOutputFile(rawOutput);
  return single ? [single] : [];
}

function extractTaskOutput(
  rawOutput: unknown,
): { text: string; files: SparkRayOutputFile[] } | undefined {
  if (typeof rawOutput === 'string') {
    return rawOutput.length > 0 ? { text: rawOutput, files: [] } : undefined;
  }
  const files = collectOutputFiles(rawOutput);
  if (files.length > 0) {
    const refs = files
      .map((file) => file.url ?? file.key)
      .filter((ref): ref is string => Boolean(ref));
    if (refs.length > 0) {
      return { text: refs.join('\n'), files };
    }
  }
  if (isPlainObject(rawOutput)) {
    for (const key of TEXT_OUTPUT_KEYS) {
      const value = rawOutput[key];
      if (typeof value === 'string' && value.length > 0) {
        return { text: value, files: [] };
      }
    }
    if (Object.keys(rawOutput).length > 0) {
      return { text: JSON.stringify(rawOutput), files: [] };
    }
  }
  return undefined;
}

function earliestOutputExpiryMs(files: readonly SparkRayOutputFile[]): number | undefined {
  let earliest: number | undefined;
  for (const file of files) {
    if (!file.expiresAt) {
      continue;
    }
    const parsed = Date.parse(file.expiresAt);
    if (!Number.isNaN(parsed) && (earliest === undefined || parsed < earliest)) {
      earliest = parsed;
    }
  }
  return earliest;
}

function canonicalize(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item, seen));
  }
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    result[key] = canonicalize((value as Record<string, unknown>)[key], seen);
  }
  return result;
}

function isSensitiveInputKey(key: string): boolean {
  if (isSecretField(key)) {
    return true;
  }
  const normalized = key
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  return SENSITIVE_INPUT_KEY_PATTERN.test(key) || SENSITIVE_INPUT_KEY_PATTERN.test(normalized);
}

function hasPrivateOrSignedString(value: string): boolean {
  const trimmed = value.trim();
  if (/^(?:sparkray|data):/i.test(trimmed) || looksLikeSecret(trimmed)) {
    return true;
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return false;
  }
  if (!isVideoCacheReferenceUrlSafe(trimmed)) {
    return true;
  }
  try {
    const url = new URL(trimmed);
    return (
      url.protocol !== 'https:' ||
      Boolean(url.username || url.password || url.search || url.hash) ||
      isLoopbackOrInternal(url.hostname)
    );
  } catch {
    return true;
  }
}

// Account-scoped SparkRay URIs, inline data URIs, signed URLs, or credential fields may refer to
// private resources. Bypass shared response caching whenever any input field carries one.
function containsPrivateInputReference(value: unknown, seen = new WeakSet<object>()): boolean {
  if (typeof value === 'string') {
    return hasPrivateOrSignedString(value);
  }
  if (value === null || typeof value !== 'object') {
    return false;
  }
  if (seen.has(value)) {
    return true;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((item) => containsPrivateInputReference(item, seen));
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveInputKey(key) && entry !== undefined && entry !== null && entry !== '') {
      return true;
    }
    if (containsPrivateInputReference(entry, seen)) {
      return true;
    }
  }
  return false;
}

function safeErrorCode(code: string | undefined): string | undefined {
  return code && SAFE_ERROR_CODE_PATTERN.test(code) ? code : undefined;
}

// Once a task is accepted, veto scheduler-level retries so a poll error never submits a second paid task.
function getAcceptedTaskErrorMetadata(
  activeTask: ActiveTaskRef,
  model: string,
): Record<string, unknown> | undefined {
  if (!activeTask.taskId) {
    return undefined;
  }
  return {
    taskId: activeTask.taskId,
    model,
    ...(activeTask.state === undefined ? {} : { state: activeTask.state }),
    rateLimitRetryable: false,
  };
}

function buildDeadlineTimeoutResponse(
  activeTask: ActiveTaskRef,
  model: string,
  timeoutMs: number,
): ErrorResponse {
  if (activeTask.taskId) {
    return {
      error: `SparkRay task ${activeTask.taskId} timed out after ${timeoutMs}ms.`,
      metadata: getAcceptedTaskErrorMetadata(activeTask, model),
    };
  }
  return { error: 'SparkRay task request timed out.' };
}

function remainingAttemptTimeoutMs(exec: CallExecutionContext): number | undefined {
  if (exec.deadlineSignal.aborted) {
    return undefined;
  }
  const remainingMs = exec.deadline - Date.now();
  return remainingMs > 0 ? Math.min(getRequestTimeoutMs(), remainingMs) : undefined;
}

async function readJsonPayload(
  response: Response,
  callerSignal: AbortSignal | undefined,
  malformedError: string,
): Promise<{ data: unknown } | { error: string }> {
  try {
    const data = await readWithResponseDeadline(response, () => response.json());
    throwIfAborted(callerSignal);
    return { data };
  } catch (error) {
    throwIfAborted(callerSignal);
    if (error instanceof SyntaxError) {
      return { error: malformedError };
    }
    throw error;
  }
}

// Raw transport errors may include authorization headers or submitted prompt text.
function taskError(error: unknown, metadata?: Record<string, unknown>): ProviderResponse {
  if (error instanceof HttpRateLimitError) {
    const { kind, status, statusText, headers = {} } = error;
    return {
      error: formatRateLimitErrorMessage(error),
      metadata: { ...metadata, rateLimitKind: kind, http: { status, statusText, headers } },
    };
  }
  if (
    error instanceof TaskDeadlineTimeoutError ||
    (error instanceof Error && /timeout|timed out/i.test(error.message))
  ) {
    return {
      error: 'SparkRay task request timed out.',
      ...(metadata ? { metadata } : {}),
    };
  }
  return {
    error: 'SparkRay task request failed.',
    ...(metadata ? { metadata } : {}),
  };
}

function validateSpendOptions(
  config: SparkRayConfig,
): { maxCostLimit?: ParsedUsd; quoteFirst: boolean } | { error: string } {
  if (config.quoteFirst !== undefined && typeof config.quoteFirst !== 'boolean') {
    return { error: 'SparkRay quoteFirst must be a boolean.' };
  }
  const quoteFirst = config.quoteFirst ?? true;
  let maxCostLimit: ParsedUsd | undefined;
  if (config.maxCostUsd !== undefined) {
    maxCostLimit = parsePositiveUsd(config.maxCostUsd);
    if (!maxCostLimit) {
      return {
        error:
          'SparkRay maxCostUsd must be a positive USD decimal amount with at most 9 fractional digits.',
      };
    }
    if (quoteFirst !== true) {
      return { error: 'SparkRay maxCostUsd requires quoteFirst to be enabled.' };
    }
  }
  return { maxCostLimit, quoteFirst };
}

function validateTimingOptions(
  config: SparkRayConfig,
): { pollIntervalMs: number; timeoutMs: number } | { error: string } {
  const pollIntervalMs = config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  if (
    !Number.isInteger(pollIntervalMs) ||
    pollIntervalMs < MIN_POLL_INTERVAL_MS ||
    pollIntervalMs > MAX_POLL_INTERVAL_MS
  ) {
    return {
      error: `SparkRay pollIntervalMs must be an integer between ${MIN_POLL_INTERVAL_MS} and ${MAX_POLL_INTERVAL_MS}.`,
    };
  }

  const timeoutMs = config.timeoutMs ?? getRequestTimeoutMs();
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    return {
      error: `SparkRay timeoutMs must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}.`,
    };
  }
  return { pollIntervalMs, timeoutMs };
}

export class SparkRayTaskProvider implements ApiProvider {
  readonly modelName: string;
  readonly config: SparkRayConfig;
  private readonly providerId?: string;
  private readonly env: ProviderOptions['env'];

  constructor(modelName: string, options: ProviderOptions<SparkRayConfig> = {}) {
    const trimmedModel = modelName.trim();
    if (!trimmedModel) {
      throw new Error(
        'SparkRay model name is required. Use sparkray:<model>, for example sparkray:alibaba/z-image-turbo/text-to-image.',
      );
    }
    this.modelName = trimmedModel;
    this.providerId = options.id;
    this.config = { apiKeyEnvar: 'SPARKRAY_API_KEY', ...options.config };
    this.env = options.env;
  }

  id(): string {
    return this.providerId ?? `sparkray:${this.modelName}`;
  }

  toString(): string {
    return `[SparkRay Task Provider ${this.modelName}]`;
  }

  toJSON() {
    // Environment overrides, gateway paths, callbacks and input assets can all carry secrets.
    const { promptField, quoteFirst, maxCostUsd, pollIntervalMs, timeoutMs } = this.config;
    return {
      provider: 'sparkray',
      model: this.modelName,
      config: { promptField, quoteFirst, maxCostUsd, pollIntervalMs, timeoutMs },
    };
  }

  getApiKey(): string | undefined {
    return this.config.apiKey ?? resolveProviderApiKey(this.config, this.env, ['SPARKRAY_API_KEY']);
  }

  private resolveOrigin(): string | undefined {
    const raw =
      this.config.apiBaseUrl ??
      resolveProviderEnv(this.env, ['SPARKRAY_API_BASE_URL'])?.value ??
      DEFAULT_API_BASE_URL;
    return normalizeOrigin(raw);
  }

  private getPersistentCacheScope(
    origin: string,
    apiKey: string,
  ): Record<string, string> | undefined {
    const namespace =
      typeof this.config.cacheNamespace === 'string'
        ? this.config.cacheNamespace.trim()
        : undefined;
    if (
      !namespace ||
      looksLikeSecret(namespace) ||
      namespace === apiKey ||
      origin.includes(apiKey) ||
      !isVideoCacheReferenceUrlSafe(origin) ||
      looksLikeSecret(origin)
    ) {
      return undefined;
    }

    try {
      const url = new URL(origin);
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.search ||
        url.hash ||
        url.pathname.split('/').some((segment) => {
          try {
            const decoded = decodeURIComponent(segment);
            return isSecretField(decoded) || looksLikeSecret(decoded) || decoded === apiKey;
          } catch {
            return true;
          }
        })
      ) {
        return undefined;
      }
    } catch {
      return undefined;
    }

    return { 'api-base-url': origin, 'account-namespace': namespace };
  }

  private resolveRequest(
    prompt: string,
    context?: CallApiContextParams,
  ): ResolvedRequest | { error: string } {
    const promptConfig = context?.prompt?.config as SparkRayConfig | undefined;
    const mergedConfig: SparkRayConfig = { ...this.config, ...promptConfig };

    if (mergedConfig.model !== undefined && mergedConfig.model !== this.modelName) {
      return { error: `SparkRay model mismatch. Use ${this.id()} and omit config.model.` };
    }
    if (!prompt.trim()) {
      return { error: 'SparkRay requires a non-empty prompt.' };
    }
    if (
      mergedConfig.promptField !== undefined &&
      (typeof mergedConfig.promptField !== 'string' || !mergedConfig.promptField.trim())
    ) {
      return { error: 'SparkRay promptField must be a non-empty string.' };
    }
    if (
      (this.config.input !== undefined && !isPlainObject(this.config.input)) ||
      (promptConfig?.input !== undefined && !isPlainObject(promptConfig.input))
    ) {
      return { error: 'SparkRay input must be a JSON object.' };
    }

    const origin = this.resolveOrigin();
    if (
      promptConfig?.apiBaseUrl !== undefined &&
      normalizeOrigin(promptConfig.apiBaseUrl) !== origin
    ) {
      return {
        error: 'Set SparkRay apiBaseUrl on the provider. Prompts cannot redirect its API key.',
      };
    }
    if (!origin) {
      return {
        error:
          'SparkRay apiBaseUrl must be an HTTPS URL (or loopback/internal HTTP) without credentials, query, or fragment.',
      };
    }

    if (
      mergedConfig.webhookUrl !== undefined &&
      (typeof mergedConfig.webhookUrl !== 'string' || !isValidWebhookUrl(mergedConfig.webhookUrl))
    ) {
      return { error: 'SparkRay webhookUrl must be a public HTTPS URL without credentials.' };
    }

    const spend = validateSpendOptions(mergedConfig);
    if ('error' in spend) {
      return spend;
    }
    if (this.config.maxCostUsd !== undefined && promptConfig && 'maxCostUsd' in promptConfig) {
      const cap = parsePositiveUsd(this.config.maxCostUsd);
      if (!cap || !spend.maxCostLimit || spend.maxCostLimit.nanos > cap.nanos) {
        return { error: 'A prompt cannot raise or remove the SparkRay provider maxCostUsd limit.' };
      }
    }
    const timing = validateTimingOptions(mergedConfig);
    if ('error' in timing) {
      return timing;
    }

    const promptField = mergedConfig.promptField?.trim() ?? 'prompt';
    const input: Record<string, unknown> = {
      ...(this.config.input ?? {}),
      ...(promptConfig?.input ?? {}),
      [promptField]: prompt,
    };

    return {
      origin,
      input,
      quoteFirst: spend.quoteFirst,
      maxCostLimit: spend.maxCostLimit,
      pollIntervalMs: timing.pollIntervalMs,
      timeoutMs: timing.timeoutMs,
      webhookUrl: mergedConfig.webhookUrl,
    };
  }

  private async quoteTask(
    origin: string,
    apiKey: string,
    input: Record<string, unknown>,
    maxCostLimit: ParsedUsd | undefined,
    exec: CallExecutionContext,
  ): Promise<QuoteCheck | ErrorResponse> {
    const attemptTimeoutMs = remainingAttemptTimeoutMs(exec);
    if (attemptTimeoutMs === undefined) {
      return { error: 'SparkRay task request timed out.' };
    }

    const response = await fetchWithRetries(
      `${origin}/api/v1/jobs/quote`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: this.modelName, input }),
        signal: exec.effectiveSignal,
        redirect: 'error',
      },
      attemptTimeoutMs,
    );
    throwIfAborted(exec.callerSignal);
    if (!response.ok) {
      await response.body?.cancel();
      throwIfAborted(exec.callerSignal);
      return { error: `SparkRay quote request failed (HTTP ${response.status}).` };
    }

    const parsed = await readJsonPayload(
      response,
      exec.callerSignal,
      'SparkRay returned a malformed quote response.',
    );
    if ('error' in parsed) {
      return { error: parsed.error };
    }

    const quoteCheck = evaluateQuotePayload(parsed.data);
    if ('error' in quoteCheck) {
      return { error: quoteCheck.error };
    }
    if (maxCostLimit && quoteCheck.worstCaseNanos > maxCostLimit.nanos) {
      return {
        error: `SparkRay quoted worst-case cost ($${quoteCheck.worstCaseUsd}) exceeds maxCostUsd ($${maxCostLimit.text}).`,
        metadata: {
          model: this.modelName,
          quotedCostUsd: quoteCheck.amountUsd,
          worstCaseCostUsd: quoteCheck.worstCaseUsd,
          maxCostUsd: maxCostLimit.text,
        },
      };
    }
    return quoteCheck;
  }

  private async createTask(
    request: ResolvedRequest,
    apiKey: string,
    expectedCost: string | undefined,
    exec: CallExecutionContext,
  ): Promise<NormalizedTaskRecord | ErrorResponse> {
    const attemptTimeoutMs = remainingAttemptTimeoutMs(exec);
    if (attemptTimeoutMs === undefined) {
      return { error: 'SparkRay task request timed out.' };
    }

    const createBody: Record<string, unknown> = {
      model: this.modelName,
      input: request.input,
      ...(expectedCost === undefined ? {} : { expectedCost }),
      ...(request.webhookUrl === undefined ? {} : { webhookUrl: request.webhookUrl }),
    };
    const response = await fetchWithRetries(
      `${request.origin}/v1/tasks`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': randomUUID(),
        },
        body: JSON.stringify(createBody),
        signal: exec.effectiveSignal,
        redirect: 'error',
      },
      attemptTimeoutMs,
    );
    throwIfAborted(exec.callerSignal);
    if (!response.ok) {
      await response.body?.cancel();
      throwIfAborted(exec.callerSignal);
      if (response.status === 409 && expectedCost !== undefined) {
        return {
          error: 'SparkRay task creation failed (HTTP 409): quoted price may have changed.',
        };
      }
      return { error: `SparkRay task creation failed (HTTP ${response.status}).` };
    }

    const parsed = await readJsonPayload(
      response,
      exec.callerSignal,
      'SparkRay returned a malformed task acceptance response.',
    );
    if ('error' in parsed) {
      return { error: parsed.error };
    }
    const created = normalizeTaskRecord(parsed.data);
    return created ?? { error: 'SparkRay returned a malformed task acceptance response.' };
  }

  private async pollUntilTerminal(
    request: ResolvedRequest,
    apiKey: string,
    activeTask: ActiveTaskRef,
    exec: CallExecutionContext,
  ): Promise<NormalizedTaskRecord | ErrorResponse> {
    const taskId = activeTask.taskId!;

    for (;;) {
      throwIfAborted(exec.callerSignal);
      const attemptTimeoutMs = remainingAttemptTimeoutMs(exec);
      if (attemptTimeoutMs === undefined) {
        return buildDeadlineTimeoutResponse(activeTask, this.modelName, exec.timeoutMs);
      }

      const response = await fetchWithRetries(
        `${request.origin}/v1/tasks/${encodeURIComponent(taskId)}`,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          signal: exec.effectiveSignal,
          redirect: 'error',
        },
        attemptTimeoutMs,
      );
      throwIfAborted(exec.callerSignal);
      if (!response.ok) {
        await response.body?.cancel();
        throwIfAborted(exec.callerSignal);
        return {
          error: `SparkRay task poll failed (HTTP ${response.status}).`,
          metadata: getAcceptedTaskErrorMetadata(activeTask, this.modelName),
        };
      }

      const parsed = await readJsonPayload(
        response,
        exec.callerSignal,
        'SparkRay returned a malformed task status response.',
      );
      if ('error' in parsed) {
        return {
          error: parsed.error,
          metadata: getAcceptedTaskErrorMetadata(activeTask, this.modelName),
        };
      }

      const task = normalizeTaskRecord(parsed.data);
      if (!task) {
        return {
          error: 'SparkRay returned a malformed task status response.',
          metadata: getAcceptedTaskErrorMetadata(activeTask, this.modelName),
        };
      }

      activeTask.state = task.state;
      if (TERMINAL_STATES.has(task.state)) {
        return task;
      }

      const waitRemaining = exec.deadline - Date.now();
      if (exec.deadlineSignal.aborted || waitRemaining <= 0) {
        return buildDeadlineTimeoutResponse(activeTask, this.modelName, exec.timeoutMs);
      }
      await sleepWithAbort(Math.min(request.pollIntervalMs, waitRemaining), exec.effectiveSignal);
    }
  }

  private buildTerminalResponse(
    terminalTask: NormalizedTaskRecord,
    started: number,
    quoteCheck?: QuoteCheck,
  ): { response: ProviderResponse; cacheEntry?: CachedTaskResult } {
    const settledCost = parseNonNegativeCostNumber(terminalTask.cost);
    const taskModel = terminalTask.model || this.modelName;
    const costField = settledCost === undefined ? {} : { cost: settledCost };
    const settledField =
      terminalTask.settled === undefined ? {} : { settled: terminalTask.settled };

    if (terminalTask.state !== 'succeeded') {
      const code = safeErrorCode(terminalTask.errorCode);
      return {
        response: {
          error: `SparkRay task ${terminalTask.taskId} ${terminalTask.state}${code ? ` (${code})` : ''}.`,
          ...costField,
          latencyMs: Date.now() - started,
          metadata: {
            taskId: terminalTask.taskId,
            model: taskModel,
            state: terminalTask.state,
            ...settledField,
            ...(code ? { errorCode: code } : {}),
          },
        },
      };
    }

    const extracted = extractTaskOutput(terminalTask.output);
    if (!extracted) {
      return {
        response: {
          error: 'SparkRay task completed without output.',
          ...costField,
          latencyMs: Date.now() - started,
          metadata: {
            taskId: terminalTask.taskId,
            model: taskModel,
            state: terminalTask.state,
            ...settledField,
          },
        },
      };
    }

    const metadata: Record<string, unknown> = {
      taskId: terminalTask.taskId,
      model: taskModel,
      state: terminalTask.state,
      ...settledField,
      ...(quoteCheck
        ? { quotedCostUsd: quoteCheck.amountUsd, worstCaseCostUsd: quoteCheck.worstCaseUsd }
        : {}),
      ...(extracted.files.length > 0 ? { files: extracted.files } : {}),
    };

    const expiresAtMs = earliestOutputExpiryMs(extracted.files);
    const cacheEntry: CachedTaskResult = {
      output: extracted.text,
      raw: terminalTask.output,
      ...costField,
      metadata,
      ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
    };

    return {
      cacheEntry,
      response: withResponseCacheMetadata(
        {
          output: extracted.text,
          raw: terminalTask.output,
          ...costField,
          latencyMs: Date.now() - started,
          metadata,
        },
        false,
      ),
    };
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const signal = options?.abortSignal;
    throwIfAborted(signal);

    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new Error(`Missing SparkRay API key. Set ${this.config.apiKeyEnvar}.`);
    }

    const request = this.resolveRequest(prompt, context);
    if ('error' in request) {
      return { error: request.error };
    }

    const started = Date.now();
    const cacheScope = this.getPersistentCacheScope(request.origin, apiKey);
    const canCache =
      isCacheEnabled() &&
      !shouldBustProviderCache(context) &&
      cacheScope !== undefined &&
      request.webhookUrl === undefined &&
      !containsPrivateInputReference(request.input);
    const cache = canCache ? getCache() : undefined;
    const cacheKey = canCache
      ? `${this.id()}:${context?.repeatIndex ?? 0}:${sha256(
          JSON.stringify(canonicalize({ cacheScope, model: this.modelName, input: request.input })),
        )}`
      : undefined;

    if (cache && cacheKey) {
      const hit = await cache
        .get<CachedTaskResult>(cacheKey)
        .catch(() => logger.debug('SparkRay cache read failed'));
      throwIfAborted(signal);
      if (
        hit &&
        typeof hit === 'object' &&
        typeof hit.output === 'string' &&
        (hit.expiresAtMs === undefined || Date.now() < hit.expiresAtMs)
      ) {
        return withResponseCacheMetadata(
          {
            output: hit.output,
            ...(hit.raw === undefined ? {} : { raw: hit.raw }),
            ...(hit.cost === undefined ? {} : { cost: hit.cost }),
            latencyMs: Date.now() - started,
            metadata: hit.metadata,
          },
          true,
        );
      }
    }

    const deadlineController = new AbortController();
    const deadlineTimer = setTimeout(
      () => deadlineController.abort(new TaskDeadlineTimeoutError()),
      request.timeoutMs,
    );
    const exec: CallExecutionContext = {
      deadline: started + request.timeoutMs,
      timeoutMs: request.timeoutMs,
      callerSignal: signal,
      deadlineSignal: deadlineController.signal,
      effectiveSignal: signal
        ? AbortSignal.any([signal, deadlineController.signal])
        : deadlineController.signal,
    };
    const activeTask: ActiveTaskRef = {};

    try {
      let quoteCheck: QuoteCheck | undefined;

      if (request.quoteFirst) {
        const quoted = await this.quoteTask(
          request.origin,
          apiKey,
          request.input,
          request.maxCostLimit,
          exec,
        );
        if ('error' in quoted) {
          return quoted;
        }
        quoteCheck = quoted;
      }

      const created = await this.createTask(request, apiKey, quoteCheck?.amountUsd, exec);
      if ('error' in created) {
        return created;
      }
      activeTask.taskId = created.taskId;
      activeTask.state = created.state;

      const terminal = await this.pollUntilTerminal(request, apiKey, activeTask, exec);
      if ('error' in terminal) {
        return terminal;
      }

      const { response, cacheEntry } = this.buildTerminalResponse(terminal, started, quoteCheck);
      if (cache && cacheKey && cacheEntry) {
        await cache
          .set(cacheKey, cacheEntry)
          .catch(() => logger.debug('SparkRay cache write failed'));
        throwIfAborted(signal);
      }
      return response;
    } catch (error) {
      throwIfAborted(signal);
      if (deadlineController.signal.aborted) {
        return buildDeadlineTimeoutResponse(activeTask, this.modelName, request.timeoutMs);
      }
      return taskError(error, getAcceptedTaskErrorMetadata(activeTask, this.modelName));
    } finally {
      clearTimeout(deadlineTimer);
    }
  }
}
