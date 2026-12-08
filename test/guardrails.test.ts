import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { disableCache, enableCache, isCacheEnabled } from '../src/cache';
import { cloudConfig } from '../src/globalConfig/cloud';
import guardrails from '../src/guardrails';
import { withFetchRetryContext } from '../src/util/fetch/retryContext';

const endpoint = 'https://onprem.example.test';
const send = vi.fn<typeof fetch>();
const scan = {
  model: 'pii',
  results: [
    {
      flagged: true,
      categories: { person: true },
      category_scores: { person: 0.9 },
      payload: { pii: [{ entity_type: 'PERSON', start: 0, end: 3, pii: 'Ana' }] },
    },
  ],
};
let cacheEnabled: boolean;

beforeEach(() => {
  cacheEnabled = isCacheEnabled();
  disableCache();
  vi.stubEnv('PROMPTFOO_REMOTE_API_BASE_URL', undefined);
  vi.spyOn(cloudConfig, 'isEnabled').mockReturnValue(true);
  vi.spyOn(cloudConfig, 'getApiHost').mockReturnValue(endpoint + '/');
  vi.spyOn(cloudConfig, 'getApiKey').mockReturnValue('test-key');
  vi.spyOn(cloudConfig, 'getAuthHeaderName').mockReturnValue('Authorization');
  send.mockReset().mockImplementation(async () => Response.json(scan));
  vi.stubGlobal('fetch', send);
});

afterEach(() => {
  if (cacheEnabled) {
    enableCache();
  }
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function sent() {
  const [url, options] = send.mock.calls[0];
  return new Request(url, options);
}

describe('guardrails API', () => {
  it.each(['guard', 'pii', 'harm'] as const)(
    '%s sends the input to the configured cloud and returns its result',
    async (method) => {
      expect(await guardrails[method]('Ana')).toEqual(scan);
      const request = sent();
      expect(request.url).toBe(endpoint + '/v1/' + method);
      expect(request.method).toBe('POST');
      expect(request.headers.get('content-type')).toBe('application/json');
      expect(request.headers.get('authorization')).toBe('Bearer test-key');
      expect(await request.json()).toEqual({ input: 'Ana' });
    },
  );

  it.each([{ policies: ['privacy'] }, { policies: undefined }])(
    'sends the adaptive prompt with policies $policies',
    async ({ policies }) => {
      const result = {
        model: 'adaptive',
        adaptedPrompt: 'Hi [person]',
        modifications: [{ type: 'privacy', reason: 'name', original: 'Ana', modified: '[person]' }],
      };
      send.mockResolvedValueOnce(Response.json(result));
      expect(await guardrails.adaptive({ prompt: 'Hi Ana', policies })).toEqual(result);
      const request = sent();
      expect(request.url).toBe(endpoint + '/v1/adaptive');
      expect(request.method).toBe('POST');
      expect(request.headers.get('authorization')).toBe('Bearer test-key');
      expect(await request.json()).toEqual({ prompt: 'Hi Ana', policies: policies ?? [] });
    },
  );

  it('rejects a missing result from either request format', async () => {
    send.mockImplementation(async () => Response.json(null));
    await expect(guardrails.guard('text')).rejects.toThrow('No data returned');
    await expect(guardrails.adaptive({ prompt: 'text' })).rejects.toThrow('No data returned');
  });

  it('propagates transport failures', async () => {
    send.mockRejectedValue(new Error('disconnected'));
    await expect(withFetchRetryContext(0, () => guardrails.guard('Ana'))).rejects.toThrow(
      'disconnected',
    );
  });

  it('sends only the configured auth header to an on-prem gateway', async () => {
    vi.mocked(cloudConfig.getAuthHeaderName).mockReturnValue('X-Cloud-Auth');
    await guardrails.guard('text');
    expect(sent().headers.get('X-Cloud-Auth')).toBe('Bearer test-key');
    expect(sent().headers.has('Authorization')).toBe(false);
  });

  it('routes an anonymous request to the public share host', async () => {
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
    vi.mocked(cloudConfig.getApiKey).mockReturnValue(undefined);
    await guardrails.guard('text');
    expect(sent().url).toBe('https://api.promptfoo.app/v1/guard');
    expect(sent().headers.has('Authorization')).toBe(false);
  });

  it('honors an explicit host override without forwarding the cloud credential', async () => {
    vi.stubEnv('PROMPTFOO_REMOTE_API_BASE_URL', 'https://override.example.test');
    vi.mocked(cloudConfig.getAuthHeaderName).mockReturnValue('X-Cloud-Auth');
    await guardrails.guard('text');
    expect(sent().url).toBe('https://override.example.test/v1/guard');
    expect(sent().headers.has('X-Cloud-Auth')).toBe(false);
    expect(sent().headers.has('Authorization')).toBe(false);
  });
});
