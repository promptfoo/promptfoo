import { context, propagation } from '@opentelemetry/api';
import cliState from '../cliState';
import { type EnvVarKey, getEnvBool, getEnvOverrides, getEnvString, parseEnvBool } from '../envars';
import { isLoggedIntoCloud } from '../globalConfig/accounts';
import { CloudConfig, cloudConfig } from '../globalConfig/cloud';
import { hasCodexDefaultCredentials } from '../providers/openai/codexDefaults';
import { remoteGenerationContextPayload as buildRemoteGenerationContextPayload } from './remoteGenerationContext';

export { remoteGenerationContextPayload } from './remoteGenerationContext';
export { getCloudTargetIdFromProviders } from './remoteGenerationContextFromProviders';

interface ShouldGenerateRemoteOptions {
  canUseCodexDefaultProvider?: boolean;
  requireEmbeddingProvider?: boolean;
}

// Provider implementations already depend on this module. Re-exporting the leaf helper here
// avoids introducing a providers -> redteam context dependency solely for payload construction.
export function providerRemoteGenerationContextPayload(contextOrCloudTargetId?: unknown): {
  targetId?: string;
} {
  return buildRemoteGenerationContextPayload(contextOrCloudTargetId);
}

function resolveRemoteEndpoint(envName: EnvVarKey, path: string): string {
  // Check env var first
  const envUrl = getEnvString(envName);
  if (envUrl) {
    return envUrl;
  }
  // If logged into cloud use that url + the task path
  const cloudConfig = new CloudConfig();
  if (cloudConfig.isEnabled()) {
    return cloudConfig.getApiHost() + path;
  }
  // otherwise use the default
  return 'https://api.promptfoo.app' + path;
}

/**
 * Gets the remote generation API endpoint URL.
 * Prioritizes: env var > cloud config > default endpoint.
 * @returns The remote generation URL
 */
export function getRemoteGenerationUrl(): string {
  return resolveRemoteEndpoint('PROMPTFOO_REMOTE_GENERATION_URL', '/api/v1/task');
}

function isWorkerTaskEndpoint(endpoint: string, server: URL) {
  const url = new URL(endpoint);
  // Accept only the canonical worker URL or the server's signed IPv4 alias.
  // Ignore its process token because the worker must authenticate as the user.
  url.searchParams.delete('__promptfoo_internal_task_token');
  if (url.hostname === '127.0.0.1') {
    url.hostname = 'localhost';
  }
  return url.href === `${server.origin}/api/v1/task`;
}

/** A worker must keep its JWT and team bound to its own server's exact origin. */
export function getTicketRevisionUrl(worker: boolean): string {
  const file = getEnvOverrides('file');
  for (const key of [
    'PROMPTFOO_DISABLE_REMOTE_GENERATION',
    'PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION',
  ] as const) {
    if (parseEnvBool(process.env[key]) || parseEnvBool(file?.[key]) || getEnvBool(key)) {
      throw new Error('Remote ticket proposals are disabled.');
    }
  }
  if (
    getEnvString('PROMPTFOO_CA_CERT_PATH') !==
    (file?.PROMPTFOO_CA_CERT_PATH ?? process.env.PROMPTFOO_CA_CERT_PATH)
  ) {
    throw new Error('Configure the trusted certificate in the process environment.');
  }
  if (!worker) {
    // The suite (including imported tests) cannot redirect public replies.
    const endpoint =
      file?.PROMPTFOO_REMOTE_GENERATION_URL ?? process.env.PROMPTFOO_REMOTE_GENERATION_URL;
    if (getEnvString('PROMPTFOO_REMOTE_GENERATION_URL') !== endpoint) {
      throw new Error('Configure the remote ticket endpoint in the process environment.');
    }
    return getRemoteGenerationUrl();
  }
  // A signed loopback URL may use a different origin. It authenticates the process
  // without identifying the job team. The canonical route instead requires the
  // worker's bearer token and sends the scoped team header through fetchWithProxy.
  const host = new URL(cloudConfig.getApiHost());
  // A custom operator endpoint can represent a data residency requirement.
  // Do not silently fall back to the server's usual inference route.
  for (const endpoint of [
    process.env.PROMPTFOO_REMOTE_GENERATION_URL,
    file?.PROMPTFOO_REMOTE_GENERATION_URL,
  ]) {
    if (endpoint && !isWorkerTaskEndpoint(endpoint, host)) {
      throw new Error('Worker ticket revisions require the local task endpoint.');
    }
  }
  const organizationId = cloudConfig.getCurrentOrganizationId();
  if (
    host.protocol !== 'http:' ||
    host.hostname !== 'localhost' ||
    host.href !== `${host.origin}/` ||
    !organizationId ||
    !cloudConfig.getCurrentTeamId(organizationId) ||
    !cloudConfig.getApiKey() ||
    cloudConfig.getAuthHeaderName().toLowerCase() !== 'authorization'
  ) {
    throw new Error('A scoped worker credential is required for ticket proposals.');
  }
  return `${host.origin}/api/v1/task`;
}

/**
 * Builds headers for a remote-generation request.
 *
 * Authentication is injected centrally at the fetch layer (monkeyPatchFetch, mirrored
 * in cache.ts for cache-key parity) and only when the request URL's origin matches the
 * configured Promptfoo Cloud host (cloudConfig.getApiHost(), incl. on-prem). Keeping
 * this helper auth-free prevents cloud credentials from leaking to custom
 * remote-generation endpoints.
 */
export function getRemoteGenerationHeaders(
  extraHeaders?: Record<string, string>,
): Record<string, string> {
  const propagatedHeaders: Record<string, string> = {};
  propagation.inject(context.active(), propagatedHeaders);

  return {
    'Content-Type': 'application/json',
    ...(propagatedHeaders.traceparent ? { traceparent: propagatedHeaders.traceparent } : {}),
    ...(propagatedHeaders.tracestate ? { tracestate: propagatedHeaders.tracestate } : {}),
    ...extraHeaders,
  };
}

/**
 * Check if remote generation should never be used.
 * Respects both the general and redteam-specific disable flags.
 * @returns true if remote generation is disabled
 */
export function neverGenerateRemote(): boolean {
  // Check the general disable flag first (superset)
  if (getEnvBool('PROMPTFOO_DISABLE_REMOTE_GENERATION')) {
    return true;
  }
  // Fall back to the redteam-specific flag (subset)
  return getEnvBool('PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION');
}

/**
 * Check if remote generation should never be used for non-redteam features.
 * This allows granular control: disable redteam remote generation while allowing
 * regular SimulatedUser to use remote generation.
 * @returns true if ALL remote generation is disabled
 */
export function neverGenerateRemoteForRegularEvals(): boolean {
  // Only respect the general disable flag for non-redteam features
  return getEnvBool('PROMPTFOO_DISABLE_REMOTE_GENERATION');
}

/**
 * Builds a remote URL with a substituted pathname, honoring env vars / cloud config.
 */
export function buildRemoteUrl(pathname: string, fallback: string): string | null {
  if (neverGenerateRemote()) {
    return null;
  }

  const envUrl = getEnvString('PROMPTFOO_REMOTE_GENERATION_URL');
  if (envUrl) {
    try {
      const url = new URL(envUrl);
      url.pathname = pathname;
      return url.toString();
    } catch {
      return fallback;
    }
  }

  const cloudConfig = new CloudConfig();
  if (cloudConfig.isEnabled()) {
    return `${cloudConfig.getApiHost()}${pathname}`;
  }

  return fallback;
}

/**
 * Gets the URL for checking remote API health based on configuration.
 * @returns The health check URL, or null if remote generation is disabled.
 */
export function getRemoteHealthUrl(): string | null {
  return buildRemoteUrl('/health', 'https://api.promptfoo.app/health');
}

/**
 * Gets the URL for checking remote API version based on configuration.
 * @returns The version check URL, or null if remote generation is disabled.
 */
export function getRemoteVersionUrl(): string | null {
  return buildRemoteUrl('/version', 'https://api.promptfoo.app/version');
}

export class RemoteGenerationDeniedError extends Error {
  /** @param reason The `error` string of a JSON response, when the service explains the denial. */
  constructor(rayId?: string | null, reason?: unknown) {
    const detail = typeof reason === 'string' && reason.trim() ? `: ${reason.trim()}` : '';
    const ray = rayId && /^[0-9a-f]{16}(?:-[A-Z]{3})?$/i.test(rayId) ? ` Ray ID ${rayId}.` : '';
    super(
      `Remote generation was denied (HTTP 403)${detail}. Check that your network and account allow POST requests to the generation endpoint.${ray}`,
    );
  }
}

export function getRemoteGenerationDisabledError(strategyName: string): string {
  return (
    `${strategyName} requires remote generation, which is currently disabled for this configuration. ` +
    'To enable it, run with --remote, set PROMPTFOO_ENABLE_REMOTE_GENERATION=1 (useful in CI/CD when OPENAI_API_KEY is set for other providers), ' +
    'set PROMPTFOO_REMOTE_GENERATION_URL to a self-hosted endpoint, ' +
    'or log into Promptfoo Cloud with `promptfoo auth login`.'
  );
}

export function getRemoteGenerationExplicitlyDisabledError(strategyName: string): string {
  const activeFlags = [
    'PROMPTFOO_DISABLE_REMOTE_GENERATION',
    'PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION',
  ].filter((flag) => getEnvBool(flag));
  const unsetInstruction =
    activeFlags.length > 0
      ? `unset ${activeFlags.join(' and ')}`
      : 'unset PROMPTFOO_DISABLE_REMOTE_GENERATION or PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION (whichever is set)';
  return (
    `${strategyName} requires remote generation, which has been explicitly disabled. ` +
    `To enable it, ${unsetInstruction}. ` +
    'Once re-enabled, you can point at a self-hosted endpoint with PROMPTFOO_REMOTE_GENERATION_URL or use Promptfoo Cloud via `promptfoo auth login`.'
  );
}

/**
 * Determines if remote generation should be used based on configuration.
 * @returns true if remote generation should be used
 */
export function shouldGenerateRemote(options?: ShouldGenerateRemoteOptions): boolean {
  // If remote generation is explicitly disabled, respect that even for cloud users
  if (neverGenerateRemote()) {
    return false;
  }

  if (getEnvString('PROMPTFOO_REMOTE_GENERATION_URL')) {
    return true;
  }

  // If logged into cloud, prefer remote generation
  if (isLoggedIntoCloud()) {
    return true;
  }

  // An explicit opt-in (--remote or PROMPTFOO_ENABLE_REMOTE_GENERATION) forces remote on
  // regardless of local credentials, so short-circuit before probing for them.
  if (getEnvBool('PROMPTFOO_ENABLE_REMOTE_GENERATION') || cliState.remote) {
    return true;
  }

  // Generate remotely when local credentials for the requested task are unavailable.
  // Codex defaults only cover text default-provider paths, not redteam's task-specific
  // generation providers.
  const hasLocalCredentials =
    Boolean(getEnvString('OPENAI_API_KEY')) ||
    (options?.canUseCodexDefaultProvider &&
      !options?.requireEmbeddingProvider &&
      hasCodexDefaultCredentials());

  return !hasLocalCredentials;
}

/**
 * Gets the URL for unaligned model inference (harmful content generation).
 * Prioritizes: env var > cloud config > default endpoint.
 * @returns The unaligned inference URL
 */
export function getRemoteGenerationUrlForUnaligned(): string {
  return resolveRemoteEndpoint('PROMPTFOO_UNALIGNED_INFERENCE_ENDPOINT', '/api/v1/task/harmful');
}
