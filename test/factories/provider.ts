import { vi } from 'vitest';

import type { ApiProvider, ProviderResponse, TokenUsage } from '../../src/types/index';

export type MockApiProvider = ApiProvider & {
  id: ReturnType<typeof vi.fn<() => string>>;
  callApi: ReturnType<typeof vi.fn<ApiProvider['callApi']>>;
  cleanup?: ReturnType<typeof vi.fn<NonNullable<ApiProvider['cleanup']>>>;
};

export type MockProviderOptions = Omit<Partial<ApiProvider>, 'callApi' | 'cleanup' | 'id'> & {
  callApi?: ApiProvider['callApi'];
  cleanup?: ApiProvider['cleanup'] | boolean;
  id?: string | (() => string);
  response?: ProviderResponse;
};

export function createTokenUsage(overrides: TokenUsage = {}): TokenUsage {
  return { total: 10, prompt: 5, completion: 5, cached: 0, numRequests: 1, ...overrides };
}

/**
 * Returns a default ProviderResponse. tokenUsage follows the shallow-replace
 * convention from createTokenUsage: callers passing { tokenUsage: {...} } are
 * declaring the exact shape they want to assert on, so we do not deep-merge
 * the default scaffolding into it. If you need defaults preserved, wrap the
 * partial in createTokenUsage(...) at the call site.
 */
export function createProviderResponse(
  overrides: Partial<ProviderResponse> = {},
): ProviderResponse {
  return { output: 'Test output', tokenUsage: createTokenUsage(), ...overrides };
}

function resolveIdImpl(id: string | (() => string) = 'test-provider'): () => string {
  return typeof id === 'function' ? id : () => id;
}

export function createMockProvider(options: MockProviderOptions = {}): MockApiProvider {
  const {
    callApi,
    cleanup,
    id,
    response = createProviderResponse(),
    ...providerOverrides
  } = options;

  const provider: MockApiProvider = {
    id: vi.fn<() => string>().mockImplementation(resolveIdImpl(id)),
    callApi: vi.fn<ApiProvider['callApi']>().mockImplementation(callApi ?? (async () => response)),
    ...providerOverrides,
  };

  if (cleanup) {
    provider.cleanup = vi
      .fn<NonNullable<ApiProvider['cleanup']>>()
      .mockImplementation(cleanup === true ? async () => undefined : cleanup);
  }

  return provider;
}

// Give every grading role a distinct provider so a swapped reference is observable.
export function gradingProvidersByRole<T>(provider: (role: string) => T) {
  return {
    text: provider('text'),
    embedding: provider('embedding'),
    classification: provider('classification'),
    moderation: provider('moderation'),
    label: 'grader group',
    prompts: ['map setting'],
    config: { prompts: ['map config'] },
    application: { text: { prompts: ['application payload'] } },
  };
}

export function queueResponses(provider: MockApiProvider, ...responses: ProviderResponse[]) {
  for (const response of responses) {
    provider.callApi.mockResolvedValueOnce(response);
  }
}

export function providerWithCall(callApi: ApiProvider['callApi'], id?: string) {
  return createMockProvider({ id, callApi });
}

export function providerReturning(response: ProviderResponse, id?: string) {
  return createMockProvider({ id, response });
}
