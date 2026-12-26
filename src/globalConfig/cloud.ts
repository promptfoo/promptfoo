import logger from '../logger';
import { type LoginResponse, UserSchemas } from '../types/api/user';
import { readGlobalConfig, writeGlobalConfigPartial } from './globalConfig';

import type { GlobalConfig } from '../configTypes';

export const CLOUD_API_HOST = 'https://api.promptfoo.app';

const DEFAULT_APP_URL = 'https://www.promptfoo.app';
const CLOUD_HOSTNAMES = new Set([
  new URL(CLOUD_API_HOST).hostname,
  new URL(DEFAULT_APP_URL).hostname,
  new URL('https://promptfoo.app').hostname,
]);

// Free customers created before this date are grandfathered into auto-share.
export const SHARING_CUTOFF_DATE = new Date('2026-03-09T00:00:00Z');

function normalizeApiHost(host: string): string {
  return host.replace(/\/+$/, '');
}

function isPromptfooCloudHost(url: string): boolean {
  try {
    const hostname = new URL(url).hostname.toLowerCase().replace(/\.$/, '');
    return CLOUD_HOSTNAMES.has(hostname);
  } catch {
    return false;
  }
}

let hasWarnedAboutLegacyApiHost = false;

function warnOnceAboutLegacyApiHost(): void {
  if (hasWarnedAboutLegacyApiHost) {
    return;
  }
  hasWarnedAboutLegacyApiHost = true;
  logger.warn(
    'Ignoring the API_HOST environment variable for Promptfoo Cloud routing. ' +
      'To point at a self-hosted deployment, use PROMPTFOO_CLOUD_API_URL or ' +
      '`promptfoo auth login --host <url>`.',
  );
}

type CloudTokenValidation = Omit<LoginResponse, 'success'> & {
  user: { createdAt?: string };
  hasActiveLicense?: boolean;
};

type CloudConfigState = NonNullable<GlobalConfig['cloud']> & { appUrl: string };

export class CloudConfig {
  private configState: CloudConfigState | null = null;

  constructor(initializeImmediately: boolean = true) {
    if (initializeImmediately) {
      void this.config;
    }
  }

  private get config(): CloudConfigState {
    this.configState ??= this.readConfig();
    return this.configState;
  }

  private readConfig(): CloudConfigState {
    const savedConfig = readGlobalConfig()?.cloud || {};
    return { ...savedConfig, appUrl: savedConfig.appUrl || DEFAULT_APP_URL };
  }

  /**
   * Returns the API key from config file or PROMPTFOO_API_KEY environment variable.
   * Config file takes precedence over environment variable.
   */
  private resolveApiKey(): string | undefined {
    return this.config.apiKey || process.env.PROMPTFOO_API_KEY;
  }

  /**
   * Returns the API host from config file, PROMPTFOO_CLOUD_API_URL environment variable,
   * or defaults to the standard cloud API host.
   * Config file takes precedence over environment variable.
   *
   * Trailing slashes are stripped so callers that append a path (e.g.
   * `${getApiHost()}/api/v1/...`) never produce a double slash. On-prem hosts
   * entered via `promptfoo auth login --host https://host/` commonly include one.
   */
  private resolveApiHost(): string {
    // The generic API_HOST env var is intentionally NOT consulted: the cloud
    // origin decides where monkeyPatchFetch sends the saved bearer token, and
    // env files routinely define API_HOST for the app under test. Self-hosted
    // deployments must use `promptfoo auth login --api-host <url>` or
    // PROMPTFOO_CLOUD_API_URL. process.env is read directly (not
    // getEnvString) so an eval config's `env` block can never influence it.
    const host = this.config.apiHost || process.env.PROMPTFOO_CLOUD_API_URL || CLOUD_API_HOST;
    // monkeyPatchFetch resolves the host on every request, including evals that
    // never touch Cloud, so only warn when a Cloud credential is actually in
    // play — that's the only case where the legacy variable ever had an effect.
    if (
      !this.config.apiHost &&
      !process.env.PROMPTFOO_CLOUD_API_URL &&
      process.env.API_HOST &&
      this.resolveApiKey()
    ) {
      warnOnceAboutLegacyApiHost();
    }
    return normalizeApiHost(host);
  }

  /**
   * Returns the header name used to carry the Cloud API credential, from config file,
   * PROMPTFOO_CLOUD_AUTH_HEADER environment variable, or the default `Authorization`.
   * Config file takes precedence over environment variable, matching resolveApiHost().
   *
   * process.env is read directly (not getEnvString) for the same reason as
   * PROMPTFOO_CLOUD_API_URL: an eval config's `env` block must never be able to
   * influence Cloud auth routing.
   */
  private resolveAuthHeaderName(): string {
    return this.config.authHeaderName || process.env.PROMPTFOO_CLOUD_AUTH_HEADER || 'Authorization';
  }

  isEnabled(): boolean {
    return !!this.resolveApiKey();
  }

  setApiHost(apiHost: string): void {
    this.saveConfig({ ...this.config, apiHost: normalizeApiHost(apiHost) });
  }

  setApiKey(apiKey: string): void {
    this.saveConfig({ ...this.config, apiKey });
  }

  getApiKey(): string | undefined {
    return this.resolveApiKey();
  }

  getApiHost(): string {
    return this.resolveApiHost();
  }

  setAuthHeaderName(authHeaderName: string): void {
    this.saveConfig({ ...this.config, authHeaderName });
  }

  getAuthHeaderName(): string {
    return this.resolveAuthHeaderName();
  }

  /**
   * Returns the header(s) to attach to a Cloud API request for the current credential,
   * or `undefined` when no API key is resolved. Callers should spread the result
   * conditionally (`...(cloudConfig.getAuthHeaders() ?? {})`) rather than sending a
   * header with a `Bearer undefined` value.
   */
  getAuthHeaders(): Record<string, string> | undefined {
    const token = this.getApiKey();
    if (!token) {
      return undefined;
    }
    return { [this.getAuthHeaderName()]: `Bearer ${token}` };
  }

  setAppUrl(appUrl: string): void {
    this.saveConfig({ ...this.config, appUrl });
  }

  getAppUrl(): string {
    return this.config.appUrl;
  }

  getSharing(): boolean | undefined {
    return this.config.sharing;
  }

  /**
   * Sets the sharing preference. Note: this value is only updated at authentication time
   * (via `validateAndSetApiToken`) and may become stale if the user's license status
   * changes between re-authentications.
   */
  setSharing(sharing: boolean): void {
    this.saveConfig({ ...this.config, sharing });
  }

  delete(): void {
    this.saveConfig({});
  }

  private saveConfig(cloud: GlobalConfig['cloud']): void {
    writeGlobalConfigPartial({ cloud });
    this.configState = this.readConfig();
  }

  saveValidatedApiToken(
    token: string,
    apiHost: string,
    authHeaderName: string,
    { user, organization, app, hasActiveLicense }: CloudTokenValidation,
    selection?: { organizationId: string; teamId?: string },
  ): void {
    // Team IDs and sharing preferences only have meaning within the original host.
    const host = normalizeApiHost(apiHost);
    const cloud: CloudConfigState = {
      ...(host === this.getApiHost() && this.config),
      apiKey: token,
      apiHost: host,
      authHeaderName,
      appUrl: app.url,
      currentOrganizationId: selection?.organizationId ?? organization.id,
    };
    if (selection?.teamId) {
      cloud.teams = {
        ...cloud.teams,
        [selection.organizationId]: { currentTeamId: selection.teamId },
      };
    }
    // On-prem installations are always enterprise deployments. Applying the
    // public-cloud hasActiveLicense gate to on-prem hosts incorrectly disables
    // auto-sharing to the on-prem Report Server when the server omits the field
    // or returns false because it has no licence-check logic. The validated app
    // URL keeps hosted Cloud behind an API proxy on the public-cloud license gate.
    const isPublicCloud = isPromptfooCloudHost(apiHost) || isPromptfooCloudHost(app.url);
    if (!isPublicCloud) {
      cloud.sharing = true;
    } else if (typeof hasActiveLicense === 'boolean') {
      const createdAt = user?.createdAt ? new Date(user.createdAt) : null;
      const isGrandfathered = createdAt != null && createdAt < SHARING_CUTOFF_DATE;
      cloud.sharing = hasActiveLicense || isGrandfathered;
    }
    // Publish the credentials and their identity in one write.
    const { account } = readGlobalConfig();
    writeGlobalConfigPartial({
      cloud,
      account: account?.email === user.email ? account : { email: user.email },
    });
    this.configState = cloud;
  }

  async validateApiToken(
    token: string,
    apiHost: string,
    authHeaderName?: string,
  ): Promise<CloudTokenValidation> {
    try {
      const { fetchWithProxy } = await import('../util/fetch/index');
      const response = await fetchWithProxy(`${normalizeApiHost(apiHost)}/api/v1/users/me`, {
        headers: {
          [authHeaderName || this.getAuthHeaderName()]: `Bearer ${token}`,
        },
        skipCloudAuthInjection: true,
      });

      if (!response.ok) {
        throw new Error('Failed to validate API token: ' + response.statusText);
      }

      const data = await response.json();
      const identity = UserSchemas.Login.Response.safeParse({ ...data, success: true });
      if (
        !identity.success ||
        !identity.data.organization.id ||
        !identity.data.user.id ||
        !identity.data.app.url
      ) {
        throw new Error('Invalid Cloud login response');
      }
      const { user, organization, app } = identity.data;
      return {
        user: { ...user, createdAt: data.user.createdAt },
        organization,
        app,
        hasActiveLicense:
          typeof data.hasActiveLicense === 'boolean' ? data.hasActiveLicense : undefined,
      };
    } catch (err) {
      const error = err as Error & { cause?: string };
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`[Cloud] Failed to validate API token with host ${apiHost}: ${errorMessage}`);
      if (error.cause) {
        logger.error(`Cause: ${error.cause}`);
      }
      throw error;
    }
  }

  async validateAndSetApiToken(
    token: string,
    apiHost: string,
  ): Promise<CloudTokenValidation & { hasActiveLicense: boolean }> {
    const authHeaderName = this.getAuthHeaderName();
    const login = await this.validateApiToken(token, apiHost, authHeaderName);
    this.saveValidatedApiToken(token, apiHost, authHeaderName, login);
    return { ...login, hasActiveLicense: login.hasActiveLicense ?? false };
  }

  getCurrentOrganizationId(): string | undefined {
    return this.config.currentOrganizationId;
  }

  setCurrentOrganization(organizationId: string): void {
    this.saveConfig({ ...this.config, currentOrganizationId: organizationId });
  }

  getCurrentTeamId(organizationId?: string): string | undefined {
    if (organizationId) {
      return this.config.teams?.[organizationId]?.currentTeamId;
    }
    return this.config.currentTeamId;
  }

  setCurrentTeamId(teamId: string, organizationId?: string): void {
    const selection = { currentTeamId: teamId };
    this.saveConfig({
      ...this.config,
      ...(organizationId
        ? { teams: { ...this.config.teams, [organizationId]: selection } }
        : selection),
    });
  }
}

// singleton instance
// The CLI initializes this singleton lazily after early --env-file handling. Direct CloudConfig
// instances retain eager initialization for backward compatibility.
export const cloudConfig = new CloudConfig(false);
