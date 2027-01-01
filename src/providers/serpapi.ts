import { fetchWithCache } from '../cache';
import { sha256 } from '../util/createHash';
import { formatRateLimitErrorMessage, HttpRateLimitError } from '../util/fetch/errors';
import { REDACTED } from '../util/sanitizer';
import { ellipsize } from '../util/text';
import { resolveProviderApiKey } from './credentials';
import { getRequestTimeoutMs, shouldBustProviderCache, throwIfAborted } from './shared';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderOptions,
  ProviderResponse,
} from '../types/providers';

interface SerpApiConfig {
  apiKey?: string;
  apiKeyEnvar?: string;
  /** Engine parameters such as `gl`, `hl` or `num`, sent unchanged. */
  params?: Record<string, string | number | boolean>;
}

interface SerpApiResult {
  title?: string;
  link?: string;
  patent_link?: string;
  snippet?: string;
  date?: string;
}

interface SerpApiResponse {
  error?: unknown;
  search_metadata?: { id?: string; status?: string };
  search_information?: { organic_results_state?: string };
  organic_results?: SerpApiResult[];
}

const RATE_LIMIT_HEADERS = [
  'retry-after',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
];

// The key travels in the query string, so errors and echoed URLs can contain it in encoded form.
function redactKey(text: string, apiKey: string): string {
  const formEncoded = new URLSearchParams([['', apiKey]]).toString().slice(1);
  return [apiKey, encodeURIComponent(apiKey), formEncoded].reduce(
    (redacted, value) => redacted.split(value).join(REDACTED),
    text,
  );
}

/** Keep only the fields this provider reads, without the key, before they reach the disk cache. */
function sanitizeSearch(data: unknown, apiKey: string): SerpApiResponse {
  const search = data as SerpApiResponse | null;
  const { id, status } = search?.search_metadata ?? {};
  const kept: SerpApiResponse = {
    error: search?.error,
    search_metadata: { id, status },
    search_information: {
      organic_results_state: search?.search_information?.organic_results_state,
    },
    organic_results: Array.isArray(search?.organic_results)
      ? search.organic_results.map(({ title, link, patent_link, snippet, date }) => ({
          title,
          link: link ?? patent_link,
          snippet,
          date,
        }))
      : undefined,
  };
  return JSON.parse(JSON.stringify(kept), (_name, value) =>
    typeof value === 'string' ? redactKey(value, apiKey) : value,
  );
}

// A gateway in front of SerpApi can return an object instead of a message.
function errorMessage(error: unknown): string | undefined {
  if (!error) {
    return undefined;
  }
  return typeof error === 'string' ? error : JSON.stringify(error);
}

// A search without matches is a success, although SerpApi also sets `error` on it.
function isEmptySearch(data: SerpApiResponse): boolean {
  return (
    data.search_metadata?.status === 'Success' &&
    data.search_information?.organic_results_state === 'Fully empty'
  );
}

export class SerpApiProvider implements ApiProvider {
  readonly config: SerpApiConfig;
  private readonly env: ProviderOptions['env'];

  constructor(
    readonly engine: string,
    options: ProviderOptions<SerpApiConfig> = {},
  ) {
    this.config = { apiKeyEnvar: 'SERPAPI_API_KEY', ...options.config };
    this.env = options.env;
  }

  id() {
    return `serpapi:${this.engine}`;
  }

  getApiKey() {
    return resolveProviderApiKey(this.config, this.env, ['SERPAPI_API_KEY']);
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
      throw new Error(`Missing SerpApi API key. Set ${this.config.apiKeyEnvar}.`);
    }
    const { params }: SerpApiConfig = { ...this.config, ...context?.prompt?.config };
    const url = new URL('https://serpapi.com/search.json');
    for (const [name, value] of Object.entries({
      ...params,
      engine: this.engine,
      q: prompt,
      output: 'json',
    })) {
      url.searchParams.set(name, String(value));
    }
    url.searchParams.delete('api_key');
    url.searchParams.sort();
    const cacheKey = `serpapi:v1:${sha256(url.search)}`;
    url.searchParams.set('api_key', apiKey);
    const redact = (text: string) => redactKey(text, apiKey);
    const fail = (detail: string) => ({
      error: `SerpApi error: ${ellipsize(redact(detail), 1000)}`,
    });

    try {
      const { data, cached, status, statusText, latencyMs } = await fetchWithCache<SerpApiResponse>(
        url.href,
        // Transport logs include raw errors and response bodies, which could echo the key.
        { redirect: 'error', headers: { 'x-promptfoo-silent': 'true' }, signal },
        getRequestTimeoutMs(),
        'json',
        {
          cacheKey,
          bust: shouldBustProviderCache(context),
          canCacheResponse: (body) => {
            const search = body as SerpApiResponse | null;
            return (
              search?.search_metadata?.status !== 'Error' && Array.isArray(search?.organic_results)
            );
          },
          sanitizeResponse: (response) => ({
            data: sanitizeSearch(response.data, apiKey),
            statusText: redact(response.statusText),
            headers: {},
          }),
        },
      );
      if (status < 200 || status >= 300) {
        return fail(`HTTP ${status} ${errorMessage(data.error) ?? statusText}`);
      }
      const isEmpty = isEmptySearch(data);
      if (!isEmpty && (data.error || data.search_metadata?.status === 'Error')) {
        return fail(errorMessage(data.error) ?? 'Search failed.');
      }
      const results = isEmpty ? [] : data.organic_results;
      if (!Array.isArray(results)) {
        return fail(`${this.engine} returned no organic_results.`);
      }
      return {
        cached,
        latencyMs,
        output: results,
        metadata: { searchId: data.search_metadata?.id },
      };
    } catch (error) {
      throwIfAborted(signal);
      if (error instanceof HttpRateLimitError) {
        const { kind, status } = error;
        const detail = errorMessage((error.body as SerpApiResponse | null | undefined)?.error);
        // SerpApi also uses 429 for an exhausted account, which retrying cannot fix.
        const rateLimitKind = detail?.includes('run out of searches') ? 'quota' : kind;
        const statusText = redact(error.statusText);
        const headers = Object.fromEntries(
          Object.entries(error.headers ?? {})
            .filter(([name]) => RATE_LIMIT_HEADERS.includes(name.toLowerCase()))
            .map(([name, value]) => [name, redact(value)]),
        );
        return {
          ...fail(formatRateLimitErrorMessage(error, detail)),
          metadata: { rateLimitKind, http: { status, statusText, headers } },
        };
      }
      return fail(String(error));
    }
  }
}
