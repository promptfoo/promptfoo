import { vertexResponsesModelError } from '../../contracts/providerConfig/vertexResponsesModel';
import { resolveProviderEnv } from '../env';
import { OpenAiResponsesProvider } from '../openai/responses';
import { waitForPromiseWithAbort } from '../shared';
import { GoogleAuthManager } from './auth';
import { getVertexGatewayUrl } from './shared';

import type { OpenAiResponsesConfig } from '../openai/config';
import type { GoogleAuthConfig } from './auth';

type VertexResponsesConfig = OpenAiResponsesConfig & GoogleAuthConfig;
type VertexResponsesOptions = Omit<
  NonNullable<ConstructorParameters<typeof OpenAiResponsesProvider>[1]>,
  'config'
> & { config?: VertexResponsesConfig };

/** OpenAI models on Google Cloud use Responses with Google OAuth credentials. */
export class VertexResponsesProvider extends OpenAiResponsesProvider {
  declare config: VertexResponsesConfig;

  private readonly apiBaseUrl: string;

  constructor(modelName: string, options: VertexResponsesOptions = {}) {
    const error = vertexResponsesModelError(modelName, options.config);
    if (error) {
      throw new Error(error);
    }
    super(modelName, options);
    if (
      !this.config.apiBaseUrl &&
      GoogleAuthManager.resolveRegion(this.config, this.env, false) !== 'global'
    ) {
      throw new Error(
        'Vertex Responses currently uses the global endpoint. Set config.region to global, ' +
          'or set config.apiBaseUrl to an endpoint supplied during onboarding.',
      );
    }
    const projectId =
      this.config.projectId ||
      resolveProviderEnv(this.env, [
        'VERTEX_PROJECT_ID',
        'GOOGLE_PROJECT_ID',
        'GOOGLE_CLOUD_PROJECT',
      ])?.value;

    if (!this.config.apiBaseUrl && !projectId) {
      throw new Error(
        'Vertex Responses requires config.projectId or GOOGLE_CLOUD_PROJECT. ' +
          'Alternatively, set config.apiBaseUrl to your Google Cloud Responses base URL.',
      );
    }
    if (this.config.apiBaseUrl) {
      this.apiBaseUrl = getVertexGatewayUrl(this.config.apiBaseUrl, 'baseUrl');
    } else {
      // Shorthand GPT IDs previously used Vertex Predict. Preserve their Vertex gateway
      // rather than allowing the switch to Responses to route private headers elsewhere.
      const host =
        this.config.apiHost ||
        resolveProviderEnv(this.env, ['VERTEX_API_HOST'])?.value ||
        'aiplatform.googleapis.com';
      const root = getVertexGatewayUrl(host, 'host');
      this.apiBaseUrl = `${root}/v1/projects/${encodeURIComponent(projectId!)}/locations/global/publishers/openai/v1`;
    }
  }

  id(): string {
    return `vertex:responses:${this.modelName}`;
  }

  override async getOpenAiBody(...args: Parameters<OpenAiResponsesProvider['getOpenAiBody']>) {
    const error =
      vertexResponsesModelError(this.modelName, this.config) ??
      vertexResponsesModelError(this.modelName, args[1]?.prompt?.config);
    if (error) {
      throw new Error(error);
    }
    return super.getOpenAiBody(...args);
  }

  getApiUrl(): string {
    // Never allow ambient OPENAI_API_HOST or OPENAI_BASE_URL to redirect Google credentials.
    return this.apiBaseUrl;
  }

  requiresApiKey(): boolean {
    return false;
  }

  getApiKey(): undefined {
    return undefined;
  }

  getOpenAiRequestHeaders(
    customHeaders: Record<string, string> | undefined = this.config.headers,
  ): Record<string, string> {
    return customHeaders ?? {};
  }

  protected getRequestAuthentication() {
    // Keep one identity through retries, polling and cancellation of this request.
    const { credentials, googleAuthOptions, keyFilename, scopes } = this.config;
    const explicitAuth =
      credentials ||
      googleAuthOptions?.credentials ||
      googleAuthOptions?.keyFile ||
      googleAuthOptions?.keyFilename ||
      googleAuthOptions?.authClient ||
      googleAuthOptions?.apiKey ||
      googleAuthOptions?.clientOptions?.apiKey;
    const selectedFilename =
      keyFilename ?? (explicitAuth ? undefined : GoogleAuthManager.getAdcFilename(this.env));
    if (selectedFilename !== undefined && !selectedFilename.trim()) {
      throw new Error('Vertex Responses credential file path is empty.');
    }

    let authClient: ReturnType<typeof GoogleAuthManager.getOAuthClient> | undefined;
    return async (signal?: AbortSignal): Promise<HeadersInit> => {
      signal?.throwIfAborted();
      authClient ??= GoogleAuthManager.getOAuthClient(
        { credentials, env: this.env, googleAuthOptions, keyFilename, scopes },
        false,
      ).catch((error) => {
        authClient = undefined;
        throw error;
      });
      const { client } = await waitForPromiseWithAbort(authClient, signal);
      signal?.throwIfAborted();
      // The Google client refreshes expiring credentials; retain quota-project headers too.
      const headers = await waitForPromiseWithAbort<HeadersInit>(
        client.getRequestHeaders(this.apiBaseUrl),
        signal,
      );
      signal?.throwIfAborted();
      return headers;
    };
  }

  protected shouldBustCache(): boolean {
    // A project can have several principals. Do not share cached responses across them or
    // persist credentials (or their hashes) as a substitute for a principal cache identity.
    return true;
  }

  protected getBillingModelName(): string {
    // Google Cloud prices/discounts need not match OpenAI. Explicit config.cost still works.
    return `vertex:${this.modelName}`;
  }

  protected getObservableToolCost(): number {
    // Report configured token costs without assuming OpenAI's hosted-tool prices.
    return 0;
  }
}
