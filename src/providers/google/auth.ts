/**
 * Centralized authentication manager for Google AI providers.
 *
 * This module handles authentication for both Google AI Studio and Vertex AI,
 * with support for API keys, OAuth/ADC, and service account credentials.
 *
 * Environment variable priority is aligned with the Python SDK:
 * 1. config.apiKey (explicit)
 * 2. VERTEX_API_KEY (Vertex mode only)
 * 3. GOOGLE_API_KEY (primary - Python SDK alignment)
 * 4. GEMINI_API_KEY (secondary)
 * 5. PALM_API_KEY (legacy)
 */

import fs from 'node:fs';

import cliState from '../../cliState';
import { getEnvOverrides, getEnvString, getProviderEnvString } from '../../envars';
import { getExplicitProviderEnv } from '../../envOverrides';
import logger from '../../logger';
import { maybeLoadFromExternalFile } from '../../util/file';
import { getGoogleProviderRoute, NATIVE_GOOGLE_INTERACTIONS_MODELS } from '../constants';
import { resolveProviderEnv } from '../env';
import type { GoogleAuthOptions } from 'google-auth-library';

import type { EnvOverrides } from '../../types/env';
import type { CompletionOptions, GoogleProviderConfig } from './types';

// gcp-metadata emits a `MetadataLookupWarning` of the form
// `received unexpected error = ${err.message} code = ${code}` when the optional ADC probe cannot
// reach the metadata host. Match the stable prefix (scoped by the warning type) rather than the
// fully-interpolated string: the err.message/code suffix varies by failure mode (the codeless
// `All promises were rejected`/`UNKNOWN` aggregate, plus non-allowlisted codes like ETIMEDOUT or
// EAI_AGAIN), and a dependency reword of that suffix would otherwise silently defeat suppression.
// Unrelated warnings and other warning types still surface.
const EXPECTED_GCP_METADATA_LOOKUP_WARNING_PREFIX = 'received unexpected error = ';

function getHostAdcFilename(): string | undefined {
  const filename = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  return filename || process.env.google_application_credentials || filename;
}

function getScopedAdcFilename(env?: EnvOverrides): string | undefined {
  return (
    getProviderEnvString(env, 'GOOGLE_APPLICATION_CREDENTIALS') ??
    getEnvOverrides()?.GOOGLE_APPLICATION_CREDENTIALS ??
    getEnvOverrides('file')?.GOOGLE_APPLICATION_CREDENTIALS
  );
}

async function readAdcCredentials(filename: string): Promise<object> {
  if (fs.statSync(filename, { throwIfNoEntry: false })?.isFile() === false) {
    throw new Error('[Google] GOOGLE_APPLICATION_CREDENTIALS must point to a regular file.');
  }
  const content = await fs.promises.readFile(filename, {
    encoding: 'utf8',
    flag: fs.constants.O_RDONLY | fs.constants.O_NONBLOCK,
  });
  let credentials: unknown;
  try {
    credentials = JSON.parse(content);
  } catch {
    // The SDK's explicit keyFilename supports PEM, but ADC requires JSON.
    throw new Error('[Google] GOOGLE_APPLICATION_CREDENTIALS must point to a valid ADC JSON file.');
  }
  if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) {
    throw new Error(
      '[Google] GOOGLE_APPLICATION_CREDENTIALS must contain an ADC credential JSON object.',
    );
  }
  return credentials;
}

let activeGcpMetadataLookupWarningSuppressions = 0;
let restoreEmitWarning: (() => void) | undefined;

// The optional ADC probe should stay quiet when gcp-metadata cannot reach its hosts,
// while explicit Vertex authentication and unrelated process warnings remain visible.
async function suppressExpectedGcpMetadataLookupWarning<T>(action: () => Promise<T>): Promise<T> {
  if (activeGcpMetadataLookupWarningSuppressions === 0) {
    const originalEmitWarning = process.emitWarning;
    const wrappedEmitWarning = ((warning: string | Error, ...args: unknown[]) => {
      const message = warning instanceof Error ? warning.message : warning;
      const type = warning instanceof Error ? warning.name : args[0];

      if (
        type === 'MetadataLookupWarning' &&
        typeof message === 'string' &&
        message.startsWith(EXPECTED_GCP_METADATA_LOOKUP_WARNING_PREFIX)
      ) {
        return;
      }

      Reflect.apply(originalEmitWarning, process, [warning, ...args]);
    }) as typeof process.emitWarning;

    process.emitWarning = wrappedEmitWarning;
    restoreEmitWarning = () => {
      if (process.emitWarning === wrappedEmitWarning) {
        process.emitWarning = originalEmitWarning;
      }
    };
  }

  activeGcpMetadataLookupWarningSuppressions += 1;
  try {
    return await action();
  } finally {
    activeGcpMetadataLookupWarningSuppressions -= 1;
    if (activeGcpMetadataLookupWarningSuppressions === 0) {
      restoreEmitWarning?.();
      restoreEmitWarning = undefined;
    }
  }
}

/**
 * Configuration for Google authentication
 */
export interface GoogleAuthConfig {
  /** API key for Google AI Studio or Vertex AI express mode */
  apiKey?: string;
  /** Service account credentials (JSON string or file:// path) */
  credentials?: string;
  /** Google Cloud project ID */
  projectId?: string;
  /** Google Cloud region for Vertex AI */
  region?: string;
  /** Whether to use Vertex AI mode */
  vertexai?: boolean;
  /** Google auth library options passthrough */
  googleAuthOptions?: Partial<GoogleAuthOptions>;
  /** Path to service account key file */
  keyFilename?: string;
  /** Custom OAuth scopes */
  scopes?: string | string[];
  /**
   * Control mutual exclusivity validation behavior.
   * When true: Throws an error if both apiKey AND projectId/region are explicitly set.
   * When false (default): Only warns about conflicts for backward compatibility.
   * @default false
   */
  strictMutualExclusivity?: boolean;
}

/**
 * Options for creating OAuth client
 */
export interface OAuthClientOptions {
  env?: EnvOverrides;
  projectId?: string;
  /** Service account credentials (JSON string or file:// path) */
  credentials?: string;
  /** Google auth library options passthrough */
  googleAuthOptions?: Partial<GoogleAuthOptions>;
  /** Custom OAuth scopes */
  scopes?: string | string[];
  /** Path to service account key file */
  keyFilename?: string;
}

/**
 * Result of API key resolution
 */
export interface ApiKeyResult {
  /** The resolved API key, or undefined if not found */
  apiKey: string | undefined;
  /** The source of the API key for debugging */
  source: 'config' | 'VERTEX_API_KEY' | (typeof AI_STUDIO_API_KEYS)[number] | 'none';
}

export const AI_STUDIO_API_KEYS = ['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'PALM_API_KEY'] as const;

/** Keep project-scoped Vertex Interactions targets on OAuth across API changes. */
export function usesVertexExpressMode(
  config: GoogleProviderConfig,
  env: EnvOverrides | undefined,
  apiKey?: string,
): boolean {
  const hasOAuthConfig = Boolean(
    config.credentials ||
      config.keyFilename ||
      config.googleAuthOptions?.keyFilename ||
      config.googleAuthOptions?.keyFile ||
      config.googleAuthOptions?.authClient ||
      config.googleAuthOptions?.credentials,
  );
  const providerScopedRegion = config.region || env?.VERTEX_REGION || env?.GOOGLE_CLOUD_LOCATION;
  const hasProviderScopedOAuthConfig = Boolean(
    config.projectId ||
      config.googleAuthOptions?.projectId ||
      env?.VERTEX_PROJECT_ID ||
      env?.GOOGLE_PROJECT_ID ||
      env?.GOOGLE_CLOUD_PROJECT ||
      (providerScopedRegion && providerScopedRegion !== 'global'),
  );
  const explicitlyRequestedExpress =
    config.expressMode === true ||
    Boolean(config.apiKey) ||
    (Boolean(env?.VERTEX_API_KEY) && !hasProviderScopedOAuthConfig);
  const effectiveRegion =
    config.region || resolveProviderEnv(env, ['VERTEX_REGION', 'GOOGLE_CLOUD_LOCATION'])?.value;
  const hasProjectScopedOAuthConfig = Boolean(
    config.projectId ||
      config.googleAuthOptions?.projectId ||
      resolveProviderEnv(env, ['VERTEX_PROJECT_ID', 'GOOGLE_PROJECT_ID', 'GOOGLE_CLOUD_PROJECT'])
        ?.value ||
      (effectiveRegion && effectiveRegion !== 'global'),
  );
  return (
    Boolean(apiKey) &&
    config.expressMode !== false &&
    !hasOAuthConfig &&
    (explicitlyRequestedExpress || !hasProjectScopedOAuthConfig)
  );
}

/**
 * Centralized authentication manager for Google AI providers.
 *
 * Handles:
 * - API key resolution with proper priority
 * - OAuth client creation for Vertex AI
 * - Service account credential loading
 * - Conflict detection and warnings
 */
export class GoogleAuthManager {
  private static readonly ambientScope = {};
  private static credentialProbes = new WeakMap<
    object,
    { settings: string; result: Promise<boolean> }
  >();

  /** A scoped empty path masks ambient ADC. Callers decide whether credentials are required. */
  static getAdcFilename(env?: EnvOverrides): string | undefined {
    return getScopedAdcFilename(env) ?? getHostAdcFilename();
  }

  /**
   * Get API key with proper priority order.
   *
   * Environment scope takes priority; aliases are checked in this order within each scope.
   * Priority (aligned with Python SDK):
   * 1. config.apiKey (explicit)
   * 2. VERTEX_API_KEY (Vertex mode only)
   * 3. GOOGLE_API_KEY (primary - Python SDK alignment)
   * 4. GEMINI_API_KEY (secondary)
   * 5. PALM_API_KEY (legacy)
   *
   * @param config - Provider configuration
   * @param env - Environment overrides
   * @param isVertexMode - Whether in Vertex AI mode
   * @returns The resolved API key and its source
   */
  static getApiKey(
    config: CompletionOptions,
    env?: EnvOverrides,
    isVertexMode: boolean = false,
  ): ApiKeyResult {
    // 1. Explicit config always wins
    if (config.apiKey) {
      return { apiKey: config.apiKey, source: 'config' };
    }

    const keys = isVertexMode
      ? (['VERTEX_API_KEY', 'GOOGLE_API_KEY'] as const)
      : AI_STUDIO_API_KEYS;
    // Select the scope before the alias; an empty value masks that name in lower scopes.
    const masked = new Set<string>();
    for (const layer of [
      getExplicitProviderEnv(env),
      getEnvOverrides('provider'),
      env,
      getEnvOverrides(),
      getEnvOverrides('file'),
      Object.fromEntries(keys.map((key) => [key, getEnvString(key)])),
    ]) {
      for (const source of keys) {
        const apiKey = layer?.[source];
        if (masked.has(source) || apiKey === undefined) {
          continue;
        }
        masked.add(source);
        if (!apiKey) {
          continue;
        }
        if (source === 'VERTEX_API_KEY') {
          logger.warn(
            '[Google] VERTEX_API_KEY is not a standard SDK env var. Use GOOGLE_API_KEY instead.',
          );
        } else if (source === 'PALM_API_KEY') {
          logger.warn('[Google] PALM_API_KEY is deprecated. Use GOOGLE_API_KEY instead.');
        } else if (source === 'GEMINI_API_KEY') {
          logger.debug(
            '[Google] GEMINI_API_KEY is not a standard SDK env var. Consider using GOOGLE_API_KEY.',
          );
        } else if (!isVertexMode && layer?.GEMINI_API_KEY) {
          logger.debug(
            '[Google] Both GOOGLE_API_KEY and GEMINI_API_KEY are set. Using GOOGLE_API_KEY.',
          );
        }
        return { apiKey, source };
      }
    }
    return { apiKey: undefined, source: 'none' };
  }

  /**
   * Validate authentication configuration and emit warnings or throw errors for issues.
   *
   * @param config - Authentication configuration
   * @param env - Environment overrides
   * @throws Error if strictMutualExclusivity is true and mutual exclusivity violation detected
   */
  static validateAndWarn(config: GoogleAuthConfig, env?: EnvOverrides): void {
    const { apiKey, credentials, projectId, region, vertexai, strictMutualExclusivity } = config;

    // Default to permissive mode (backward compatible)
    const isStrict = strictMutualExclusivity === true;

    // Check for Python SDK environment variables
    const useVertexEnv =
      getProviderEnvString(env, 'GOOGLE_GENAI_USE_VERTEXAI') ??
      getEnvString('GOOGLE_GENAI_USE_VERTEXAI');
    const cloudProject = env?.GOOGLE_CLOUD_PROJECT ?? getEnvString('GOOGLE_CLOUD_PROJECT');
    const hasProjectEnvironment = Boolean(
      resolveProviderEnv(env, ['VERTEX_PROJECT_ID', 'GOOGLE_PROJECT_ID', 'GOOGLE_CLOUD_PROJECT'])
        ?.value,
    );

    // SDK alignment: project/location and apiKey are mutually exclusive
    // Only applies to explicit config values, not env vars (matching SDK behavior)
    if ((projectId || region) && apiKey) {
      const message =
        '[Google] Project/location and API key are mutually exclusive in the client initializer. ' +
        'Use either apiKey for express mode OR projectId/region for OAuth mode, not both.';
      if (isStrict) {
        throw new Error(message);
      } else {
        logger.warn(message);
      }
    }

    // Warn if Python SDK env vars are set but not being used
    if (useVertexEnv && vertexai === false) {
      logger.warn(
        '[Google] GOOGLE_GENAI_USE_VERTEXAI is set but vertexai: false was specified in config. ' +
          'Config takes precedence.',
      );
    }

    if (cloudProject && projectId && cloudProject !== projectId) {
      logger.warn(
        '[Google] Both GOOGLE_CLOUD_PROJECT and config.projectId are set with different values. ' +
          'Using config.projectId.',
      );
    }

    // Check for conflicting auth methods (apiKey + credentials)
    // When both are set, API key takes precedence (express mode is automatic)
    if (apiKey && credentials) {
      logger.debug(
        '[Google] Both apiKey and credentials are set. Using API key (express mode). ' +
          'Set expressMode: false to use OAuth/ADC instead.',
      );
    }

    // Vertex mode requires either API key or project ID
    if (vertexai && !apiKey && !projectId && !hasProjectEnvironment && !credentials) {
      if (!GoogleAuthManager.getAdcFilename(env)) {
        logger.debug(
          '[Google] Vertex AI mode enabled but no projectId, credentials, or ADC detected. ' +
            'Authentication may fail.',
        );
      }
    }
  }

  /**
   * Determine if Vertex AI mode should be used.
   *
   * Priority:
   * 1. Explicit vertexai config flag
   * 2. GOOGLE_GENAI_USE_VERTEXAI env var (Python SDK compatibility)
   * 3. Auto-detect from projectId/credentials presence
   * 4. Default: false (Google AI Studio)
   *
   * @param config - Provider configuration
   * @param env - Environment overrides
   * @returns Whether to use Vertex AI mode
   */
  static determineVertexMode(
    config: CompletionOptions & { vertexai?: boolean },
    env?: EnvOverrides,
  ): boolean {
    // 1. Explicit config flag takes precedence
    if (config.vertexai !== undefined) {
      return config.vertexai;
    }

    // 2. Python SDK env var
    const useVertexEnv =
      getProviderEnvString(env, 'GOOGLE_GENAI_USE_VERTEXAI') ??
      getEnvString('GOOGLE_GENAI_USE_VERTEXAI');
    if (useVertexEnv === 'true' || useVertexEnv === '1') {
      logger.debug('[Google] Vertex AI mode enabled via GOOGLE_GENAI_USE_VERTEXAI');
      return true;
    }
    if (useVertexEnv === 'false' || useVertexEnv === '0') {
      return false;
    }

    // 3. Auto-detect from config/env (explicit project/credentials suggests Vertex)
    const hasProjectId = Boolean(
      config.projectId ||
        resolveProviderEnv(env, ['VERTEX_PROJECT_ID', 'GOOGLE_PROJECT_ID', 'GOOGLE_CLOUD_PROJECT'])
          ?.value,
    );
    const hasCredentials = Boolean(config.credentials);

    if (hasProjectId || hasCredentials) {
      logger.debug(
        '[Google] Auto-detected Vertex AI mode from projectId/credentials. ' +
          'Set vertexai: true/false explicitly to suppress this message.',
      );
      return true;
    }

    // 4. Default: Google AI Studio mode
    return false;
  }

  /**
   * Load credentials from file or return as-is.
   *
   * Supports:
   * - file:// prefix to load from external file
   * - Raw JSON string
   * - Pre-parsed object (from config loading pipeline)
   *
   * @param credentials - Credentials string, file path, or pre-parsed object
   * @returns Processed credentials JSON string
   */
  static loadCredentials(credentials?: string | object): string | undefined {
    if (!credentials) {
      return undefined;
    }

    // If credentials is already an object (e.g., parsed by config loading pipeline
    // when processing file:// paths to JSON files), convert it to a JSON string
    if (typeof credentials === 'object') {
      return JSON.stringify(credentials);
    }

    if (credentials.startsWith('file://')) {
      try {
        const loaded = maybeLoadFromExternalFile(credentials);
        // maybeLoadFromExternalFile returns parsed object for JSON files,
        // but we need a JSON string for the Google Auth library
        if (typeof loaded === 'object') {
          return JSON.stringify(loaded);
        }
        return loaded as string;
      } catch (error) {
        throw new Error(`Failed to load credentials from file: ${error}`);
      }
    }

    return credentials;
  }

  /**
   * Get or create a Google OAuth client.
   *
   * Supports googleAuthOptions passthrough for advanced configuration
   * like custom scopes, keyFilename, universeDomain, etc.
   *
   * @param options - OAuth client options (can also pass string for backward compatibility)
   * @returns OAuth client and detected project ID
   */
  static async getOAuthClient(
    options: OAuthClientOptions | string = {},
    detectProjectId = true,
  ): Promise<{ client: any; projectId: string | undefined }> {
    // Handle backward compatibility: string argument means credentials
    const opts: OAuthClientOptions =
      typeof options === 'string' ? { credentials: options } : options;
    const { credentials, googleAuthOptions, scopes, keyFilename, env } = opts;

    // Determine scopes: explicit > googleAuthOptions > default
    const resolvedScopes =
      scopes ?? googleAuthOptions?.scopes ?? 'https://www.googleapis.com/auth/cloud-platform';

    // GoogleAuth writes the domain and scopes into the options used to construct clients.
    const { universeDomain } = googleAuthOptions ?? {};
    const clientOptions = {
      ...googleAuthOptions?.clientOptions,
      // The SDK reads the snake_case alias first. Set both when the user supplied a domain.
      ...(universeDomain && { universe_domain: universeDomain, universeDomain }),
    };
    const authOptions: Partial<GoogleAuthOptions> = {
      ...googleAuthOptions,
      clientOptions,
      scopes: resolvedScopes,
    };

    // Handle keyFilename (deprecated but functional)
    if (keyFilename && !authOptions.keyFilename) {
      authOptions.keyFilename = keyFilename;
    }

    const hasConfiguredCredentialSource = Boolean(
      credentials || authOptions.credentials || authOptions.keyFilename || authOptions.keyFile,
    );

    // SDK discovery reads process.env, so forward the effective scoped inputs explicitly.
    if (
      !credentials &&
      !authOptions.credentials &&
      !authOptions.authClient &&
      !authOptions.keyFilename &&
      !authOptions.keyFile &&
      !authOptions.apiKey &&
      !authOptions.clientOptions?.apiKey
    ) {
      const adcFilename = this.getAdcFilename(env);
      if (adcFilename === '' && getHostAdcFilename()) {
        throw new Error(
          '[Google] Scoped GOOGLE_APPLICATION_CREDENTIALS is empty, but the SDK would restore its host value. Supply explicit credentials or remove the host ADC setting.',
        );
      }
      authOptions.keyFilename = adcFilename;
      if (adcFilename) {
        // The constructor's credentials path validates fields without the key-file
        // loader's PEM fallback, and retains SDK client options and project caching.
        authOptions.credentials = await readAdcCredentials(adcFilename);
      }
    }
    authOptions.projectId =
      (opts.projectId || authOptions.projectId) ??
      env?.GOOGLE_CLOUD_PROJECT ??
      getEnvString('GOOGLE_CLOUD_PROJECT');
    const scopedProjectId =
      env?.GOOGLE_CLOUD_PROJECT ??
      getEnvOverrides()?.GOOGLE_CLOUD_PROJECT ??
      getEnvOverrides('file')?.GOOGLE_CLOUD_PROJECT;
    const masksHostProject =
      authOptions.projectId === '' &&
      scopedProjectId === '' &&
      Boolean(process.env.GOOGLE_CLOUD_PROJECT);
    if (masksHostProject) {
      // Retain the SDK's other project aliases when only this variable is cleared.
      // Case-insensitive environments expose the same variable under both
      // spellings; a lowercase alias is independent only if both keys exist.
      const environmentKeys = Object.keys(process.env);
      const lowercaseProject =
        environmentKeys.includes('GOOGLE_CLOUD_PROJECT') &&
        environmentKeys.includes('google_cloud_project')
          ? process.env.google_cloud_project
          : undefined;
      authOptions.projectId =
        process.env.GCLOUD_PROJECT || process.env.gcloud_project || lowercaseProject || '';
    }
    const environmentQuotaProjectId =
      env?.GOOGLE_CLOUD_QUOTA_PROJECT ?? getEnvString('GOOGLE_CLOUD_QUOTA_PROJECT');
    // Explicit credential JSON/key files retain the SDK's quota precedence.
    // For ADC, an empty environment value falls back to the credential's quota.
    const quotaProjectId = hasConfiguredCredentialSource
      ? undefined
      : environmentQuotaProjectId || undefined;
    if (quotaProjectId !== undefined) {
      authOptions.clientOptions = { ...authOptions.clientOptions, quotaProjectId };
    }

    // Import google-auth-library
    let GoogleAuthClass;
    try {
      const importedModule = await import('google-auth-library');
      GoogleAuthClass = importedModule.GoogleAuth;
    } catch {
      throw new Error(
        'The google-auth-library package is required for Vertex AI. ' +
          'Please install it: npm install google-auth-library',
      );
    }

    // Create auth instance with merged options
    const auth = new GoogleAuthClass(authOptions);

    // Handle explicit credentials
    const processedCredentials = this.loadCredentials(credentials);

    let client;
    if (processedCredentials) {
      let parsedCredentials;
      try {
        parsedCredentials = JSON.parse(processedCredentials);
      } catch {
        throw new Error('[Google] Invalid credentials JSON format');
      }

      try {
        // External account options can replace fields in the credential source.
        // Only forward options to service accounts, including legacy keys without a type.
        const serviceAccount =
          parsedCredentials?.type === 'service_account' ||
          (!parsedCredentials?.type &&
            typeof parsedCredentials?.client_email === 'string' &&
            typeof parsedCredentials?.private_key === 'string');
        client = await auth.fromJSON(parsedCredentials, serviceAccount ? clientOptions : undefined);
      } catch {
        throw new Error('[Google] Could not load credentials');
      }
    } else {
      client = await auth.getClient();
    }

    // The SDK reapplies the host quota env after client construction. Restore the
    // resolved scoped value on this client, without changing global environment.
    // A caller-supplied authClient already owns its identity and quota settings.
    if (quotaProjectId !== undefined && client !== authOptions.authClient) {
      client.quotaProjectId = quotaProjectId;
    } else if (
      !hasConfiguredCredentialSource &&
      environmentQuotaProjectId === '' &&
      client !== authOptions.authClient &&
      process.env.GOOGLE_CLOUD_QUOTA_PROJECT
    ) {
      // SDK discovery may have applied the host quota after loading a well-known
      // file or constructing a metadata/API-key client. Restore its native
      // credential or client-option fallback when this invocation clears it.
      const credentialJson = auth.jsonContent;
      client.quotaProjectId = credentialJson
        ? 'quota_project_id' in credentialJson
          ? credentialJson.quota_project_id
          : undefined
        : authOptions.clientOptions?.quotaProjectId;
    }

    // Try to get project ID from Google Auth Library
    let projectId;
    try {
      // Only an actual host mask restricts discovery; harmless empty placeholders
      // still allow gcloud/metadata discovery. A masked project may come from the
      // selected credential file when no unmasked SDK alias is available.
      projectId = detectProjectId
        ? masksHostProject && authOptions.projectId === ''
          ? client.projectId || undefined
          : await auth.getProjectId()
        : undefined;
    } catch {
      // If Google Auth Library can't detect project ID,
      // let resolveProjectId handle the fallback logic
      projectId = undefined;
    }

    return { client, projectId };
  }

  /**
   * Resolve project ID from multiple sources.
   *
   * Priority:
   * 1. config.projectId
   * 2. Provider-scoped VERTEX_PROJECT_ID / GOOGLE_PROJECT_ID / GOOGLE_CLOUD_PROJECT
   * 3. Process-wide VERTEX_PROJECT_ID / GOOGLE_PROJECT_ID / GOOGLE_CLOUD_PROJECT
   * 4. Auto-detected from OAuth credentials
   *
   * @param config - Provider configuration
   * @param env - Environment overrides
   * @returns Resolved project ID
   */
  static async resolveProjectId(
    config: {
      projectId?: string;
      credentials?: string;
      googleAuthOptions?: Partial<GoogleAuthOptions>;
      keyFilename?: string;
      scopes?: string | string[];
    },
    env?: EnvOverrides,
  ): Promise<string> {
    const project = resolveProviderEnv(env, [
      'VERTEX_PROJECT_ID',
      'GOOGLE_PROJECT_ID',
      'GOOGLE_CLOUD_PROJECT',
    ]);
    if (project && project.name !== 'GOOGLE_CLOUD_PROJECT' && !config.projectId) {
      logger.debug(
        `[Google] ${project.name} is not a standard SDK env var. Consider using GOOGLE_CLOUD_PROJECT.`,
      );
    }
    const configuredProjectId = config.projectId || project?.value;
    if (configuredProjectId) {
      return configuredProjectId;
    }

    const { projectId: authProjectId } = await this.getOAuthClient({
      env,
      projectId: config.projectId,
      credentials: config.credentials,
      googleAuthOptions: config.googleAuthOptions,
      keyFilename: config.keyFilename,
      scopes: config.scopes,
    });
    return authProjectId || '';
  }

  /**
   * Resolve region from multiple sources.
   *
   * Priority:
   * 1. config.region
   * 2. Provider-scoped VERTEX_REGION / GOOGLE_CLOUD_LOCATION overrides
   * 3. Process-wide VERTEX_REGION / GOOGLE_CLOUD_LOCATION env vars
   * 4. Model-specific fallback region
   * 5. Default: 'global' for Vertex AI without API key (SDK aligned), 'us-central1' otherwise
   *
   * @param config - Provider configuration
   * @param env - Environment overrides
   * @param hasApiKey - Whether an API key is configured (affects default region)
   * @param modelDefaultRegion - Model-specific fallback region
   * @returns Resolved region
   */
  static resolveRegion(
    config: { region?: string },
    env?: EnvOverrides,
    hasApiKey?: boolean,
    modelDefaultRegion?: string,
  ): string {
    const region = resolveProviderEnv(env, ['VERTEX_REGION', 'GOOGLE_CLOUD_LOCATION']);
    if (region?.name === 'VERTEX_REGION' && !config.region) {
      logger.debug(
        '[Google] VERTEX_REGION is not a standard SDK env var. Consider using GOOGLE_CLOUD_LOCATION.',
      );
    }
    const configuredRegion = config.region || region?.value;

    if (configuredRegion) {
      return configuredRegion;
    }

    if (modelDefaultRegion) {
      return modelDefaultRegion;
    }

    // SDK alignment: default to 'global' when Vertex AI mode without API key
    // This matches Google's official SDK behavior
    if (hasApiKey === false) {
      return 'global';
    }

    // Default for API key mode or when hasApiKey is undefined (backward compatibility)
    return 'us-central1';
  }

  /**
   * Check if Application Default Credentials are available.
   *
   * @returns True if ADC is available
   */
  static async hasDefaultCredentials(env?: EnvOverrides): Promise<boolean> {
    const scope = cliState.envScope ?? this.ambientScope;
    const resolvedEnv = {
      scopedAdcFilename: getScopedAdcFilename(env),
      hostAdcFilename: getHostAdcFilename(),
      GOOGLE_CLOUD_PROJECT: env?.GOOGLE_CLOUD_PROJECT ?? getEnvString('GOOGLE_CLOUD_PROJECT'),
      GOOGLE_CLOUD_QUOTA_PROJECT:
        env?.GOOGLE_CLOUD_QUOTA_PROJECT ?? getEnvString('GOOGLE_CLOUD_QUOTA_PROJECT'),
    };
    const settings = JSON.stringify(resolvedEnv);
    const cached = this.credentialProbes.get(scope);
    if (cached?.settings === settings) {
      return cached.result;
    }
    const result = (async () => {
      try {
        await suppressExpectedGcpMetadataLookupWarning(() => this.getOAuthClient({ env }));
        return true;
      } catch {
        return false;
      }
    })();
    this.credentialProbes.set(scope, { settings, result });
    return result;
  }

  /**
   * Clear internal auth detection caches (useful for testing).
   */
  static clearCache(): void {
    this.credentialProbes = new WeakMap();
  }
}

// Native Interactions models accept GOOGLE_GENERATIVE_AI_API_KEY in addition
// to the standard Studio aliases. Keep credential selection in sync with routing.
export function usesNativeGoogleInteractionsAuth(providerPath: string): boolean {
  const route = getGoogleProviderRoute(providerPath);
  return route?.api === 'interactions' && NATIVE_GOOGLE_INTERACTIONS_MODELS.has(route.modelName);
}

// Re-export for backwards compatibility with existing code that imports from util.ts
export const loadCredentials = GoogleAuthManager.loadCredentials.bind(GoogleAuthManager);
export const getGoogleClient = GoogleAuthManager.getOAuthClient.bind(GoogleAuthManager);
export const resolveProjectId = GoogleAuthManager.resolveProjectId.bind(GoogleAuthManager);
export const getGoogleApiKey = GoogleAuthManager.getApiKey.bind(GoogleAuthManager);
export const determineGoogleVertexMode =
  GoogleAuthManager.determineVertexMode.bind(GoogleAuthManager);
export const hasGoogleDefaultCredentials =
  GoogleAuthManager.hasDefaultCredentials.bind(GoogleAuthManager);
export const clearCachedAuth = GoogleAuthManager.clearCache.bind(GoogleAuthManager);

// Note: OAuthClientOptions is already exported as an interface above
