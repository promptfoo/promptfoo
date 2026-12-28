import { createHash, randomUUID } from 'node:crypto';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRemoteBlobUploadCache, uploadBlobRefsForShare } from '../src/blobs/shareUpload';
import * as constants from '../src/constants';
import * as envars from '../src/envars';
import { getUserEmail } from '../src/globalConfig/accounts';
import { cloudConfig } from '../src/globalConfig/cloud';
import {
  createShareableModelAuditUrl,
  createShareableUrl,
  determineShareDomain,
  hasEvalBeenShared,
  hasModelAuditBeenShared,
  isSharingEnabled,
  stripAuthFromUrl,
} from '../src/share';
import {
  checkCloudPermissions,
  getOrgContext,
  makeRequest,
  resolveCloudTeam,
} from '../src/util/cloud';
import { inlineBlobRefsForShare } from '../src/util/inlineBlobsForShare';

import type Eval from '../src/models/eval';
import type EvalResult from '../src/models/evalResult';
import type ModelAudit from '../src/models/modelAudit';

function buildMockEval(): Partial<Eval> {
  return {
    config: {},
    author: 'test@example.com',
    prompts: [
      { provider: 'openai:gpt-4', raw: 'prompt1', label: 'prompt1' },
      { provider: 'openai:gpt-4', raw: 'prompt2', label: 'prompt2' },
    ],
    useOldResults: vi.fn().mockReturnValue(false),
    loadResults: vi.fn().mockResolvedValue(undefined),
    results: [{ id: '1' }, { id: '2' }] as EvalResult[],
    save: vi.fn().mockResolvedValue(undefined),
    toEvaluateSummary: vi.fn().mockResolvedValue({}),
    getTable: vi.fn().mockResolvedValue([]),
    getTraces: vi.fn().mockResolvedValue([]),
    id: randomUUID(),
    getResultsCount: vi.fn().mockResolvedValue(2),
    getTotalResultRowCount: vi.fn().mockResolvedValue(2),
    fetchResultsBatched: vi.fn().mockImplementation(() => {
      const iterator = {
        called: false,
        next: async () => {
          if (!iterator.called) {
            iterator.called = true;
            return { done: false, value: [{ id: '1' }, { id: '2' }] as EvalResult[] };
          }
          return { done: true, value: undefined };
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
      return iterator;
    }),
  };
}

const mockFetch = vi.fn();
const originalIsTTY = process.stdout.isTTY;

vi.mock('../src/globalConfig/cloud', () => {
  const cloudConfig = {
    isEnabled: vi.fn(),
    getApiHost: vi.fn(),
    getRequestConfig: vi.fn(),
    getApiKey: vi.fn(),
    getCurrentTeamId: vi.fn(),
    getCurrentOrganizationId: vi.fn(),
    getAppUrl: vi.fn(),
    getAuthHeaders: vi.fn(() => {
      const apiKey = cloudConfig.getApiKey();
      return apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined;
    }),
  };

  return { cloudConfig };
});
vi.mock('../src/blobs/shareUpload', () => ({
  createRemoteBlobUploadCache: vi.fn(),
  uploadBlobRefsForShare: vi.fn(),
}));
vi.mock('../src/util/inlineBlobsForShare', () => ({
  createBlobInlineCache: vi.fn(() => new Map()),
  inlineBlobRefsForShare: vi.fn(async (value: unknown) => value),
}));
vi.mock('../src/util/fetch/index.ts', () => ({
  fetchWithProxy: vi.fn((...args) => mockFetch(...args)),
  fetchWithTimeout: vi.fn().mockResolvedValue({ ok: true }),
}));

vi.mock('../src/globalConfig/accounts', () => ({
  getUserEmail: vi.fn(),
  setUserEmail: vi.fn(),
  getAuthor: vi.fn().mockReturnValue('test-author@example.com'),
  getUserId: vi.fn(),
}));

vi.mock('../src/util/cloud', () => ({
  makeRequest: vi.fn(),
  resolveCloudTeam: vi.fn(),
  checkCloudPermissions: vi.fn().mockResolvedValue(undefined),
  getOrgContext: vi.fn().mockResolvedValue(null),
}));

vi.mock('../src/envars', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/envars')>()),
  getEnvBool: vi.fn(),
  getEnvInt: vi.fn(),
  getEnvString: vi.fn().mockReturnValue(''),
  getEnvFloat: vi.fn(),
  isCI: vi.fn(),
}));

vi.mock('../src/constants', async () => {
  const actual = await vi.importActual<typeof import('../src/constants')>('../src/constants');
  return {
    ...actual,
    DEFAULT_API_BASE_URL: 'https://api.promptfoo.app',
    getShareApiBaseUrl: vi.fn().mockReturnValue('https://api.promptfoo.app'),
    getDefaultShareViewBaseUrl: vi.fn().mockReturnValue('https://promptfoo.app'),
    getShareViewBaseUrl: vi.fn().mockReturnValue('https://promptfoo.app'),
  };
});

describe('stripAuthFromUrl', () => {
  it('removes username and password from URL', () => {
    const input = 'https://user:pass@example.com/path?query=value#hash';
    const expected = 'https://example.com/path?query=value#hash';
    expect(stripAuthFromUrl(input)).toBe(expected);
  });

  it('handles URLs without auth info', () => {
    const input = 'https://example.com/path?query=value#hash';
    expect(stripAuthFromUrl(input)).toBe(input);
  });

  it('handles URLs with only username', () => {
    const input = 'https://user@example.com/path';
    const expected = 'https://example.com/path';
    expect(stripAuthFromUrl(input)).toBe(expected);
  });

  it('handles URLs with special characters in auth', () => {
    const input = 'https://user%40:p@ss@example.com/path';
    const expected = 'https://example.com/path';
    expect(stripAuthFromUrl(input)).toBe(expected);
  });

  it('returns original string for invalid URLs', () => {
    const input = 'not a valid url';
    expect(stripAuthFromUrl(input)).toBe(input);
  });

  it('handles URLs with IP addresses', () => {
    const input = 'http://user:pass@192.168.1.1:8080/path';
    const expected = 'http://192.168.1.1:8080/path';
    expect(stripAuthFromUrl(input)).toBe(expected);
  });
});

beforeEach(() => {
  vi.mocked(cloudConfig.getRequestConfig).mockImplementation(() => ({
    apiHost: cloudConfig.getApiHost(),
    appUrl: cloudConfig.getAppUrl(),
    sessionId: createHash('sha256')
      .update(
        JSON.stringify([
          cloudConfig.isEnabled(),
          cloudConfig.getApiHost(),
          cloudConfig.getAuthHeaders(),
        ]),
      )
      .digest('hex'),
    authHeaderName: 'Authorization',
    headers: cloudConfig.isEnabled()
      ? (cloudConfig.getAuthHeaders() ?? { Authorization: 'Bearer mock-api-key' })
      : undefined,
    teamId: cloudConfig.getCurrentTeamId(),
  }));
  vi.mocked(resolveCloudTeam).mockImplementation(async (config) => {
    const id =
      config?.metadata?.configId && config.metadata.teamId
        ? config.metadata.teamId
        : cloudConfig.getCurrentTeamId(cloudConfig.getCurrentOrganizationId());
    return id ? { id } : undefined;
  });
});

afterEach(() => {
  vi.resetAllMocks();
  process.stdout.isTTY = originalIsTTY;
});

describe('isSharingEnabled', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
    // Reset the mock to default value for each test
    vi.mocked(constants.getShareApiBaseUrl).mockReturnValue('https://api.promptfoo.app');
  });

  it('returns true when sharing config is set in eval record', () => {
    const mockEval: Partial<Eval> = {
      config: {
        sharing: {
          apiBaseUrl: 'https://custom-api.example.com',
        },
      },
    };

    expect(isSharingEnabled(mockEval as Eval)).toBe(true);
  });

  it('returns true when sharing env URL is set and not api.promptfoo.app', () => {
    vi.mocked(constants.getShareApiBaseUrl).mockReturnValue('https://custom-api.example.com');

    const mockEval: Partial<Eval> = {
      config: {},
    };

    expect(isSharingEnabled(mockEval as Eval)).toBe(true);
  });

  it('returns true when cloud sharing is enabled', () => {
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
    vi.mocked(cloudConfig.getApiHost).mockReturnValue('https://cloud-api.example.com');

    const mockEval: Partial<Eval> = {
      config: {},
    };

    expect(isSharingEnabled(mockEval as Eval)).toBe(true);
  });

  it('returns false when no sharing options are enabled', () => {
    // Explicitly ensure we're using the default mock return value
    vi.mocked(constants.getShareApiBaseUrl).mockReturnValue('https://api.promptfoo.app');
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);

    const mockEval: Partial<Eval> = {
      config: {},
    };

    expect(isSharingEnabled(mockEval as Eval)).toBe(false);
  });

  it('returns false when sharing config is not an object', () => {
    // Explicitly ensure we're using the default mock return value
    vi.mocked(constants.getShareApiBaseUrl).mockReturnValue('https://api.promptfoo.app');
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);

    const mockEval: Partial<Eval> = {
      config: {
        sharing: true,
      },
    };

    expect(isSharingEnabled(mockEval as Eval)).toBe(false);
  });
});

describe('determineShareDomain', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(envars.getEnvString).mockImplementation((_key: string) => '');
    vi.mocked(constants.getDefaultShareViewBaseUrl).mockReturnValue('https://promptfoo.app');
  });

  it('should use DEFAULT_SHARE_VIEW_BASE_URL when no custom domain is specified', () => {
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);

    const mockEval: Partial<Eval> = {
      config: {},
      id: 'test-eval-id',
    };

    const result = determineShareDomain(mockEval as Eval);
    expect(result.domain).toBe('https://promptfoo.app');
  });

  it('should use PROMPTFOO_REMOTE_APP_BASE_URL when specified', () => {
    const customDomain = 'https://my-custom-instance.com';
    vi.mocked(envars.getEnvString).mockImplementation((key: string) => {
      if (key === 'PROMPTFOO_REMOTE_APP_BASE_URL') {
        return customDomain;
      }
      return '';
    });

    vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);

    const mockEval: Partial<Eval> = {
      config: {},
      id: 'test-eval-id',
    };

    const result = determineShareDomain(mockEval as Eval);
    expect(result.domain).toBe(customDomain);
  });

  it('should use config sharing.appBaseUrl when provided', () => {
    const configAppBaseUrl = 'https://config-specified-domain.com';

    vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);

    const mockEval: Partial<Eval> = {
      config: {
        sharing: {
          appBaseUrl: configAppBaseUrl,
        },
      },
      id: 'test-eval-id',
    };

    const result = determineShareDomain(mockEval as Eval);
    expect(result.domain).toBe(configAppBaseUrl);
  });

  it('should prioritize config sharing.appBaseUrl over environment variables', () => {
    const configAppBaseUrl = 'https://config-specified-domain.com';
    const envAppBaseUrl = 'https://env-specified-domain.com';

    vi.mocked(envars.getEnvString).mockImplementation((key: string) => {
      if (key === 'PROMPTFOO_REMOTE_APP_BASE_URL') {
        return envAppBaseUrl;
      }
      return '';
    });

    vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);

    const mockEval: Partial<Eval> = {
      config: {
        sharing: {
          appBaseUrl: configAppBaseUrl,
        },
      },
      id: 'test-eval-id',
    };

    const result = determineShareDomain(mockEval as Eval);
    expect(result.domain).toBe(configAppBaseUrl);
  });
});

describe('model audit sharing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(envars.getEnvBool).mockReset();
    vi.mocked(cloudConfig.isEnabled).mockReset();
    vi.mocked(cloudConfig.getApiHost).mockReset();
    vi.mocked(cloudConfig.getAppUrl).mockReset();
    vi.mocked(cloudConfig.getApiKey).mockReset();
    vi.mocked(cloudConfig.getCurrentOrganizationId).mockReset();
    vi.mocked(cloudConfig.getCurrentTeamId).mockReset();
    vi.mocked(envars.getEnvBool).mockReturnValue(false);
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
    vi.mocked(cloudConfig.getApiHost).mockReturnValue('https://api.example.com');
    vi.mocked(cloudConfig.getAppUrl).mockReturnValue('https://app.example.com');
    vi.mocked(cloudConfig.getApiKey).mockReturnValue('mock-api-key');
    vi.mocked(cloudConfig.getCurrentOrganizationId).mockReturnValue('org-123');
    vi.mocked(cloudConfig.getCurrentTeamId).mockReturnValue('team-456');
  });

  const mockAudit = {
    id: 'scan-123',
    createdAt: 1,
    updatedAt: 2,
    name: 'Audit',
    author: 'test@example.com',
    modelPath: '/tmp/model.pkl',
    modelType: null,
    results: {},
    checks: [],
    issues: [],
    hasErrors: false,
    totalChecks: 1,
    passedChecks: 1,
    failedChecks: 0,
    metadata: {},
    modelId: 'owner/model',
    revisionSha: 'abc123',
    contentHash: 'sha256:def456',
    modelSource: 'huggingface',
    sourceLastModified: 123,
    scannerVersion: '0.2.30',
  } as unknown as ModelAudit;

  it('does not upload when sharing is disabled', async () => {
    vi.mocked(envars.getEnvBool).mockImplementation((key) => key === 'PROMPTFOO_DISABLE_SHARING');

    const result = await createShareableModelAuditUrl(mockAudit);

    expect(result).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('includes selected team context in share uploads', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ id: 'scan-123' }),
    });

    const result = await createShareableModelAuditUrl(mockAudit);

    expect(result).toBe('https://app.example.com/model-audit/scan-123');
    const requestBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(requestBody.teamId).toBe('team-456');
  });

  it('scopes prior-share lookup to the selected team', async () => {
    vi.mocked(makeRequest).mockResolvedValueOnce(new Response(null, { status: 200 }));

    const result = await hasModelAuditBeenShared(mockAudit);

    expect(result).toBe(true);
    expect(makeRequest).toHaveBeenCalledWith(
      'model-audits/scan-123?teamId=team-456',
      'GET',
      undefined,
      cloudConfig.getRequestConfig(),
    );
  });
});

describe('createShareableUrl', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(envars.getEnvString).mockImplementation((_key: string) => '');
    vi.mocked(envars.isCI).mockReturnValue(false);
    vi.mocked(envars.getEnvBool).mockReturnValue(false);
    vi.mocked(constants.getShareApiBaseUrl).mockReturnValue('https://api.promptfoo.app');
    vi.mocked(constants.getDefaultShareViewBaseUrl).mockReturnValue('https://promptfoo.app');
    vi.mocked(constants.getShareViewBaseUrl).mockReturnValue('https://promptfoo.app');
    vi.mocked(createRemoteBlobUploadCache).mockReturnValue(new Map());
    vi.mocked(uploadBlobRefsForShare).mockResolvedValue(undefined);
    mockFetch.mockReset();
    // Mock process.stdout.isTTY
    process.stdout.isTTY = false;
  });

  it('rejects a session switch before resolving the share destination', async () => {
    await expect(
      createShareableUrl(buildMockEval() as Eval, { expectedSessionId: 'old-session' }),
    ).rejects.toThrow('Cloud login or sharing destination changed during evaluation');
  });

  it('rejects a team resolved while another selection was temporarily active', async () => {
    vi.mocked(cloudConfig.getRequestConfig).mockReturnValueOnce({
      ...cloudConfig.getRequestConfig(),
      teamId: 'original',
      autoShareSessionId: 'consent',
    });
    await expect(
      createShareableUrl(buildMockEval() as Eval, {
        expectedSessionId: 'consent',
        cloudTeam: { id: 'other' },
      }),
    ).rejects.toThrow('Cloud team changed');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('does not initialize remote blob uploads when sharing is globally disabled', async () => {
    vi.mocked(envars.getEnvBool).mockImplementation((key) => key === 'PROMPTFOO_DISABLE_SHARING');

    await expect(createShareableUrl(buildMockEval() as Eval)).resolves.toBeNull();

    expect(createRemoteBlobUploadCache).not.toHaveBeenCalled();
    expect(uploadBlobRefsForShare).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('creates correct URL for cloud config and updates author', async () => {
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
    vi.mocked(cloudConfig.getAppUrl).mockReturnValue('https://app.example.com');
    vi.mocked(cloudConfig.getApiHost).mockReturnValue('https://api.example.com');
    vi.mocked(cloudConfig.getApiKey).mockReturnValue('mock-api-key');
    vi.mocked(cloudConfig.getCurrentTeamId).mockReturnValue(undefined);
    vi.mocked(getUserEmail).mockReturnValue('logged-in@example.com');

    const mockEval = buildMockEval();
    mockEval.author = 'original@example.com';

    // Mock the initial eval send
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ id: 'mock-eval-id' }),
    });
    // Mock the chunk send
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({}),
    });

    const result = await createShareableUrl(mockEval as Eval);
    expect(result).toBe(`https://app.example.com/eval/mock-eval-id`);
    expect(mockEval.useOldResults).toHaveBeenCalled();
  });

  it('preserves the runtime team from a server-issued unified config', async () => {
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
    vi.mocked(cloudConfig.getAppUrl).mockReturnValue('https://app.example.com');
    vi.mocked(cloudConfig.getApiHost).mockReturnValue('https://api.example.com');
    vi.mocked(cloudConfig.getApiKey).mockReturnValue('mock-api-key');
    vi.mocked(cloudConfig.getCurrentOrganizationId).mockReturnValue('org-123');
    vi.mocked(cloudConfig.getCurrentTeamId).mockReturnValue('current-team');

    const mockEval = buildMockEval();
    mockEval.config = {
      ...(mockEval.config ?? {}),
      metadata: {
        configId: 'org-scoped-template',
        teamId: 'provider-team',
      },
    };

    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ id: 'mock-eval-id' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({}),
      });

    const cloudTeam = { id: 'provider-team' };
    vi.mocked(resolveCloudTeam).mockResolvedValue(cloudTeam);
    await createShareableUrl(mockEval as Eval);

    expect(checkCloudPermissions).toHaveBeenCalledWith(
      mockEval.config,
      cloudTeam,
      cloudConfig.getRequestConfig(),
    );
    expect(getOrgContext).toHaveBeenCalledWith(cloudTeam, expect.any(Object));
    const requestBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(requestBody.config.metadata).toMatchObject({
      configId: 'org-scoped-template',
      teamId: 'provider-team',
    });
  });

  it('replaces standalone metadata with the resolved default when no current team is saved', async () => {
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
    vi.mocked(cloudConfig.getApiHost).mockReturnValue('https://api.example.com');
    vi.mocked(cloudConfig.getAppUrl).mockReturnValue('https://app.example.com');
    vi.mocked(cloudConfig.getCurrentTeamId).mockReturnValue(undefined);
    vi.mocked(resolveCloudTeam).mockResolvedValue({ id: 'default-team' });
    const mockEval = buildMockEval();
    mockEval.config = { metadata: { teamId: 'ignored-team', description: 'preserved' } };
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'remote-id' }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({}) });

    await createShareableUrl(mockEval as Eval);

    expect(JSON.parse(mockFetch.mock.calls[0][1].body).config.metadata).toEqual({
      description: 'preserved',
      teamId: 'default-team',
    });
    expect(mockEval.config.metadata?.teamId).toBe('ignored-team');
  });

  it('does not upload with standalone metadata when no accessible team exists', async () => {
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
    vi.mocked(cloudConfig.getCurrentTeamId).mockReturnValue(undefined);
    vi.mocked(resolveCloudTeam).mockRejectedValue(new Error('No accessible teams'));
    const mockEval = buildMockEval();
    mockEval.config = { metadata: { teamId: 'ignored-team' } };

    await expect(createShareableUrl(mockEval as Eval)).rejects.toThrow('No accessible teams');

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('keeps share upload host and credentials from one request snapshot', async () => {
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
    vi.mocked(cloudConfig.getAppUrl).mockReturnValue('https://app.example.com');
    vi.mocked(cloudConfig.getRequestConfig).mockReturnValue({
      apiHost: 'https://first.example.com',
      appUrl: 'https://app.example.com',
      sessionId: 'first-session',
      authHeaderName: 'X-First-Auth',
      headers: { 'X-First-Auth': 'Bearer first-key' },
      teamId: 'first-team',
    });
    vi.mocked(cloudConfig.getApiHost).mockReturnValue('https://second.example.com');
    vi.mocked(cloudConfig.getAuthHeaders).mockReturnValue({ Authorization: 'Bearer second-key' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'remote-id' }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({}) });

    await createShareableUrl(buildMockEval() as Eval, { cloudTeam: { id: 'first-team' } });

    expect(mockFetch).toHaveBeenCalledWith(
      'https://first.example.com/api/v1/results',
      expect.objectContaining({
        headers: { 'Content-Type': 'application/json', 'X-First-Auth': 'Bearer first-key' },
      }),
    );
    for (const [url, options] of mockFetch.mock.calls) {
      expect(url).toContain('https://first.example.com/');
      expect(options.headers).not.toHaveProperty('Authorization');
      expect(options.skipCloudAuthInjection).toBe(true);
    }
  });

  it('uses one supplied destination for deduplication, preflight, upload, and display', async () => {
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
    vi.mocked(cloudConfig.getApiHost).mockReturnValue('https://api.example.com');
    vi.mocked(cloudConfig.getAppUrl).mockReturnValue('https://app.example.com');
    vi.mocked(cloudConfig.getCurrentTeamId).mockReturnValue('active-a');
    const cloudTeam = { id: 'runtime-b', name: 'Runtime B', organizationId: 'org-1' };
    const mockEval = buildMockEval() as Eval;
    vi.mocked(makeRequest).mockResolvedValue({ ok: false } as Response);
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'remote-id' }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({}) });

    await hasEvalBeenShared(mockEval, cloudTeam);
    await createShareableUrl(mockEval, { cloudTeam });

    expect(resolveCloudTeam).not.toHaveBeenCalled();
    expect(makeRequest).toHaveBeenCalledWith(
      expect.stringContaining('teamId=runtime-b'),
      'GET',
      undefined,
      cloudConfig.getRequestConfig(),
    );
    expect(checkCloudPermissions).toHaveBeenCalledWith(
      mockEval.config,
      cloudTeam,
      cloudConfig.getRequestConfig(),
    );
    expect(getOrgContext).toHaveBeenCalledWith(cloudTeam, expect.any(Object));
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).config.metadata.teamId).toBe('runtime-b');
  });

  it('uses the current CLI team when runtime metadata is absent', async () => {
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
    vi.mocked(cloudConfig.getAppUrl).mockReturnValue('https://app.example.com');
    vi.mocked(cloudConfig.getApiHost).mockReturnValue('https://api.example.com');
    vi.mocked(cloudConfig.getApiKey).mockReturnValue('mock-api-key');
    vi.mocked(cloudConfig.getCurrentOrganizationId).mockReturnValue('org-123');
    vi.mocked(cloudConfig.getCurrentTeamId).mockReturnValue('current-team');

    const mockEval = buildMockEval();
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ id: 'mock-eval-id' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({}),
      });

    await createShareableUrl(mockEval as Eval);

    const requestBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(requestBody.config.metadata.teamId).toBe('current-team');
  });

  it('Cloud: creates correct URL (uses server-assigned ID for idempotency)', async () => {
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
    vi.mocked(cloudConfig.getAppUrl).mockReturnValue('https://app.example.com');
    vi.mocked(cloudConfig.getApiHost).mockReturnValue('https://api.example.com');
    vi.mocked(cloudConfig.getApiKey).mockReturnValue('mock-api-key');
    vi.mocked(cloudConfig.getCurrentTeamId).mockReturnValue(undefined);

    const originalId = randomUUID();
    const newId = randomUUID();
    const mockEval = buildMockEval();
    mockEval.id = originalId;

    // Mock the initial eval send
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ id: newId }),
    });
    // Mock the chunk send
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({}),
    });

    const result = await createShareableUrl(mockEval as Eval);
    expect(result).toBe(`https://app.example.com/eval/${newId}`);

    // Verify idempotency
    // Mock the calls again for the second attempt
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ id: newId }),
    });
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({}),
    });
    const result2 = await createShareableUrl(mockEval as Eval);
    expect(result2).toEqual(result);
  });

  it('Self-Hosted: creates unique URL for each share call', async () => {
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
    const originalId = randomUUID();
    const newId = randomUUID();
    const mockEval = buildMockEval();
    mockEval.id = originalId;

    // Mock the initial eval send
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ id: newId }),
    });
    // Mock the chunk send
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({}),
    });

    const result = await createShareableUrl(mockEval as Eval);
    expect(result).toBe(`https://promptfoo.app/eval/${newId}`);

    // Mock for second call
    const newId2 = randomUUID();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ id: newId2 }),
    });
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({}),
    });
    const result2 = await createShareableUrl(mockEval as Eval);
    expect(result2).not.toEqual(result);
  });

  it('skips email collection when author is already set', async () => {
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
    process.stdout.isTTY = true;
    vi.mocked(envars.isCI).mockReturnValue(false);
    vi.mocked(envars.getEnvBool).mockReturnValue(false);

    const mockEval = buildMockEval();
    mockEval.author = 'preset-author@example.com';

    // Mock the initial eval send
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ id: mockEval.id }),
    });
    // Mock the chunk send
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({}),
    });

    await createShareableUrl(mockEval as Eval);

    // getUserEmail should not have been called since author was already set
    expect(getUserEmail).not.toHaveBeenCalled();
    // The author should remain unchanged
    expect(mockEval.author).toBe('preset-author@example.com');
  });

  it('still backfills author from stored email when author is null in a TTY', async () => {
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
    process.stdout.isTTY = true;
    vi.mocked(envars.isCI).mockReturnValue(false);
    vi.mocked(envars.getEnvBool).mockReturnValue(false);
    vi.mocked(getUserEmail).mockReturnValue('stored@example.com');

    const mockEval = buildMockEval();
    mockEval.author = null as any;

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ id: mockEval.id }),
    });
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({}),
    });

    await createShareableUrl(mockEval as Eval);

    // getUserEmail must have been consulted since no author was set.
    expect(getUserEmail).toHaveBeenCalled();
    expect(mockEval.author).toBe('stored@example.com');
    expect(mockEval.save).toHaveBeenCalled();
  });

  describe('chunked sending', () => {
    let mockEval: Partial<Eval>;

    beforeEach(() => {
      mockEval = buildMockEval();

      vi.mocked(getUserEmail).mockReturnValue('test@example.com');
      vi.mocked(cloudConfig.getApiKey).mockReturnValue('mock-api-key');
      vi.mocked(envars.getEnvString).mockImplementation((_key: string) => '');

      mockFetch.mockReset();
    });

    it('sends chunked eval to cloud', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
      vi.mocked(cloudConfig.getAppUrl).mockReturnValue('https://app.example.com');
      vi.mocked(cloudConfig.getApiHost).mockReturnValue('https://api.example.com');
      vi.mocked(cloudConfig.getCurrentTeamId).mockReturnValue(undefined);

      // Set up mock responses
      mockFetch
        .mockImplementationOnce((_url, _options) => {
          // Initial eval data
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ id: 'mock-eval-id' }),
          });
        })
        .mockImplementationOnce((_url, _options) => {
          // Chunk of results
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({}),
          });
        });

      await createShareableUrl(mockEval as Eval);

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/v1/results',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"results":[]'),
        }),
      );
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/v1/results/mock-eval-id/results',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('[{"id":"1"},{"id":"2"}]'),
        }),
      );
    });

    it('uploads local blob refs before manually sharing a previously unshared eval', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
      vi.mocked(cloudConfig.getAppUrl).mockReturnValue('https://app.example.com');
      vi.mocked(cloudConfig.getApiHost).mockReturnValue('https://api.example.com');
      vi.mocked(cloudConfig.getCurrentTeamId).mockReturnValue(undefined);

      const hash = 'a'.repeat(64);
      const result = {
        id: 'result-1',
        promptIdx: 2,
        response: { output: `promptfoo://blob/${hash}` },
        testIdx: 1,
      } as EvalResult;
      mockEval.config = { sharing: false };
      mockEval.fetchResultsBatched = vi.fn().mockImplementation(() => {
        const iterator = {
          called: false,
          next: async () => {
            if (!iterator.called) {
              iterator.called = true;
              return { done: false, value: [result] };
            }
            return { done: true, value: undefined };
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        };
        return iterator;
      });
      mockEval.getTotalResultRowCount = vi.fn().mockResolvedValue(1);

      let releaseUpload: (() => void) | undefined;
      const uploadGate = new Promise<void>((resolve) => {
        releaseUpload = resolve;
      });
      let markUploadStarted: (() => void) | undefined;
      const uploadStarted = new Promise<void>((resolve) => {
        markUploadStarted = resolve;
      });
      vi.mocked(uploadBlobRefsForShare).mockImplementation(async () => {
        markUploadStarted?.();
        await uploadGate;
      });

      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ id: 'manual-share-id' }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({}),
        });

      const sharePromise = createShareableUrl(mockEval as Eval);
      await uploadStarted;

      expect(mockFetch).toHaveBeenCalledTimes(1);
      releaseUpload?.();

      await expect(sharePromise).resolves.toBe('https://app.example.com/eval/manual-share-id');
      expect(uploadBlobRefsForShare).toHaveBeenCalledWith(result, expect.any(Map), {
        localEvalId: mockEval.id,
        promptIdx: 2,
        remoteEvalId: 'manual-share-id',
        testIdx: 1,
        requestConfig: cloudConfig.getRequestConfig(),
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('sends chunked eval when open source self hosted', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);

      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ id: mockEval.id }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({}),
        });

      const result = await createShareableUrl(mockEval as Eval);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/eval'),
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"results":[]'),
        }),
      );
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringMatching(`/api/eval/${mockEval.id}/results`),
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('[{"id":"1"},{"id":"2"}]'),
        }),
      );
      expect(uploadBlobRefsForShare).not.toHaveBeenCalled();
      expect(result).toBe(`https://promptfoo.app/eval/${mockEval.id}`);
    });

    it('inlines blob refs scoped to the local eval for default self-hosted shares', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      // Honor env-var defaults so PROMPTFOO_SHARE_INLINE_BLOBS falls back to its
      // self-hosted default (true) instead of the flat-false mock used elsewhere.
      vi.mocked(envars.getEnvBool).mockImplementation((_key, defaultValue) =>
        Boolean(defaultValue),
      );

      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ id: mockEval.id }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({}),
        });

      const result = await createShareableUrl(mockEval as Eval);

      expect(result).toBe(`https://promptfoo.app/eval/${mockEval.id}`);
      expect(inlineBlobRefsForShare).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(Map),
        mockEval.id,
      );
      expect(uploadBlobRefsForShare).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      'strips response media before blob handling (cloud: %s)',
      async (cloud) => {
        vi.mocked(cloudConfig.isEnabled).mockReturnValue(cloud);
        vi.mocked(envars.getEnvBool).mockImplementation((_key, defaultValue) =>
          Boolean(defaultValue),
        );
        const outputUri = `promptfoo://blob/${'b'.repeat(64)}`;
        const inputUri = `promptfoo://blob/${'c'.repeat(64)}`;
        const dataUrl = 'data:image/png;base64,cHJpdmF0ZSBvdXRwdXQ=';
        const svgUrl = 'data:image/svg+xml,%3Csvg%3Eprivate%20output%3C%2Fsvg%3E';
        const preview = { samples: [outputUri, dataUrl, svgUrl], caption: 'data:ready' };
        const conversationOutput = [
          { text: 'native-conversation-private', thoughtSignature: 'private-signature' },
          { inlineData: { mimeType: 'image/png', data: 'bmF0aXZlLXByaXZhdGU=' } },
          { fileData: { mimeType: 'image/png', fileUri: outputUri } },
        ];
        const row = {
          id: 'media-row',
          testCase: { vars: { input: inputUri } },
          metadata: {
            audio: { data: outputUri },
            blobUris: [outputUri],
            preview,
            note: 'keep metadata',
          },
          response: {
            output: outputUri,
            providerTransformedOutput: outputUri,
            conversationOutput,
            audio: { data: outputUri },
            video: { url: outputUri },
            images: [{ url: outputUri }],
            metadata: {
              blobUris: [outputUri],
              audio: { data: outputUri },
              preview,
              note: 'keep metadata',
            },
          },
        };
        mockEval.config = { env: { PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'true' } };
        mockEval.fetchResultsBatched = vi.fn().mockImplementation(async function* () {
          yield [row];
        });
        mockFetch
          .mockResolvedValueOnce({ ok: true, json: async () => ({ id: mockEval.id }) })
          .mockResolvedValueOnce({ ok: true, json: async () => ({}) });

        await createShareableUrl(mockEval as Eval);

        expect(row.response.conversationOutput).toBe(conversationOutput);
        expect(row.response.conversationOutput[0]).toEqual({
          text: 'native-conversation-private',
          thoughtSignature: 'private-signature',
        });

        const scans = cloud
          ? vi.mocked(uploadBlobRefsForShare).mock.calls
          : vi.mocked(inlineBlobRefsForShare).mock.calls;
        expect(scans.length).toBeGreaterThan(0);
        for (const [value] of scans) {
          expect(JSON.stringify(value)).not.toContain(outputUri);
          expect(JSON.stringify(value)).not.toContain(dataUrl);
          expect(JSON.stringify(value)).not.toContain(svgUrl);
          expect(JSON.stringify(value)).not.toContain('native-conversation-private');
          expect(JSON.stringify(value)).not.toContain('bmF0aXZlLXByaXZhdGU=');
          expect(JSON.stringify(value)).toContain(inputUri);
        }
        const [uploaded] = JSON.parse(mockFetch.mock.calls[1][1].body);
        expect(uploaded.response).toEqual({
          output: '[output stripped]',
          metadata: {
            note: 'keep metadata',
            preview: {
              samples: ['[output stripped]', '[output stripped]', '[output stripped]'],
              caption: 'data:ready',
            },
          },
        });
        expect(uploaded.metadata).toEqual(uploaded.response.metadata);
        expect(row.response.metadata.blobUris).toEqual([outputUri]);
      },
    );

    it.each([false, true])(
      'preserves test metadata when stripping response output (override: %s)',
      async (override) => {
        const testMetadata = {
          audio: { language: 'English' },
          blobUris: ['ordinary user value'],
          preview: 'data:image/png;base64,dXNlciBpbnB1dA==',
        };
        const responseMetadata = override ? { audio: { data: 'private audio bytes' } } : undefined;
        const row = {
          id: 'metadata-row',
          testCase: { metadata: testMetadata },
          metadata: { ...testMetadata, ...responseMetadata },
          response: { output: 'private-output', metadata: responseMetadata },
        };
        mockEval.config = { env: { PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'true' } };
        mockEval.fetchResultsBatched = vi.fn().mockImplementation(async function* () {
          yield [row];
        });
        mockFetch
          .mockResolvedValueOnce({ ok: true, json: async () => ({ id: mockEval.id }) })
          .mockResolvedValueOnce({ ok: true, json: async () => ({}) });

        await createShareableUrl(mockEval as Eval);

        const [uploaded] = JSON.parse(mockFetch.mock.calls[1][1].body);
        expect(uploaded.testCase.metadata).toEqual(testMetadata);
        expect(uploaded.metadata).toEqual({
          ...testMetadata,
          ...(override && { audio: undefined }),
        });
        expect(uploaded.response.output).toBe('[output stripped]');
        expect(row.metadata.audio).toEqual(responseMetadata?.audio ?? testMetadata.audio);
      },
    );

    it('omits the duplicate legacy results from the initial share payload', async () => {
      const oldResults = { results: [{ response: { output: 'private-legacy-output' } }] };
      Object.assign(mockEval, { oldResults });
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: async () => ({ id: mockEval.id }) })
        .mockResolvedValueOnce({ ok: true, json: async () => ({}) });

      await createShareableUrl(mockEval as Eval);

      expect(JSON.parse(mockFetch.mock.calls[0][1].body)).not.toHaveProperty('oldResults');
      expect(mockEval.oldResults).toBe(oldResults);
    });

    it.each([false, true])(
      'omits runtime provider paths from uploads (strip data: %s)',
      async (stripData) => {
        vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
        vi.mocked(envars.getEnvBool).mockImplementation(
          (key) =>
            stripData &&
            [
              'PROMPTFOO_STRIP_TEST_VARS',
              'PROMPTFOO_STRIP_METADATA',
              'PROMPTFOO_STRIP_RESPONSE_OUTPUT',
            ].includes(key),
        );
        const row = {
          id: 'source-row',
          provider: {
            id: 'file:///home/alice/project/target.js',
            config: {
              basePath: '/home/alice/project',
              temperature: 0,
              tools: 'file:///home/alice/project/tools.json',
              nested: [{ schema: 'file://C:\\Users\\alice\\project\\schema.json' }],
            },
          },
          prompt: {
            raw: 'public',
            label: 'public',
            config: { provider: { id: 'echo', config: { basePath: '/home/alice/project' } } },
          },
          testCase: {
            provider: 'file:///home/alice/project/target.js',
            options: {
              provider: {
                text: {
                  id: 'openai:chat:test',
                  config: { basePath: '/home/alice/project', temperature: 0 },
                },
                embedding: 'file:///home/alice/project/embedding.js',
                classification: 'file://C:\\Users\\alice\\project\\classifier.js',
              },
            },
            assert: [
              {
                type: 'assert-set' as const,
                assert: [
                  {
                    type: 'llm-rubric' as const,
                    provider: {
                      id: 'file:///home/alice/project/grader.js',
                      config: { basePath: '/home/alice/project' },
                    },
                  },
                ],
              },
            ],
            vars: {
              basePath: 'user-variable',
              nested: {
                files: [
                  'file:///home/alice/project/input.txt',
                  'file://C:\\Users\\alice\\project\\image.png',
                ],
              },
              literal: '/ordinary/user/data',
            },
            metadata: {
              note: 'private-note',
              __promptfoo: { providerBasePath: '/home/alice/project/tests' },
            },
            providerOutput: 'private-output',
          },
        };
        mockEval.config = {
          basePath: '/home/alice/project',
          providers: [row.provider],
          tests: [
            row.testCase,
            {
              provider: 'echo',
              metadata: {
                ...row.testCase.metadata,
                __promptfoo: { ...row.testCase.metadata.__promptfoo, remote: true },
              },
            },
          ],
          defaultTest: row.testCase,
          scenarios: [{ config: [row.testCase], tests: [row.testCase] }],
        };
        const resultRow = { ...row, metadata: row.testCase.metadata };
        mockEval.fetchResultsBatched = vi.fn().mockImplementation(async function* () {
          yield [resultRow];
        });
        mockFetch
          .mockResolvedValueOnce({ ok: true, json: async () => ({ id: mockEval.id }) })
          .mockResolvedValueOnce({ ok: true, json: async () => ({}) });

        await createShareableUrl(mockEval as Eval);

        const sharedConfig = JSON.parse(mockFetch.mock.calls[0][1].body).config;
        expect(sharedConfig.tests[1].metadata.__promptfoo).toEqual({ remote: true });
        const [uploaded] = JSON.parse(mockFetch.mock.calls[1][1].body);
        for (const [, options] of mockFetch.mock.calls) {
          expect(options.body).not.toContain('/home/alice');
          expect(options.body).not.toContain('Users');
        }
        expect(uploaded.provider.id).toBe('file://target.js');
        expect(uploaded.provider.config).toEqual({
          temperature: 0,
          tools: 'file://tools.json',
          nested: [{ schema: 'file://schema.json' }],
        });
        expect(uploaded.testCase.options.provider.text.config).toEqual({ temperature: 0 });
        expect(uploaded.testCase.options.provider.classification).toBe('file://classifier.js');
        expect(row.provider.config.basePath).toBe('/home/alice/project');
        expect(row.testCase.metadata.__promptfoo.providerBasePath).toBe(
          '/home/alice/project/tests',
        );
        if (stripData) {
          expect(JSON.stringify(uploaded)).not.toContain('private-');
          expect(uploaded.testCase.vars).toBeUndefined();
        } else {
          expect(uploaded.metadata.note).toBe('private-note');
          expect(resultRow.metadata).toBe(row.testCase.metadata);
          expect(uploaded.testCase.vars.basePath).toBe('user-variable');
          expect(uploaded.testCase.vars.nested.files).toEqual([
            'file://input.txt',
            'file://image.png',
          ]);
          expect(uploaded.testCase.vars.literal).toBe('/ordinary/user/data');
          expect(row.testCase.vars.nested.files[0]).toBe('file:///home/alice/project/input.txt');
        }
      },
    );

    it('removes prompt file roots without losing map entries with matching filenames', async () => {
      const prompts = {
        'file:///home/alice/project/first/prompt.txt': 'first',
        'file:///home/alice/project/second/prompt.txt': 'second',
        'literal prompt': 'literal',
      };
      mockEval.config = { prompts };
      const prompt = {
        id: 'file:///home/alice/project/first/prompt.txt',
        raw: 'content',
        label: 'first',
        provider: 'echo',
      };
      mockEval.prompts = [prompt];
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: async () => ({ id: mockEval.id }) })
        .mockResolvedValueOnce({ ok: true, json: async () => ({}) });

      await createShareableUrl(mockEval as Eval);

      const uploaded = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(uploaded.config.prompts).toEqual([
        { raw: 'file://prompt.txt', label: 'first' },
        { raw: 'file://prompt.txt', label: 'second' },
        { raw: 'literal prompt', label: 'literal' },
      ]);
      expect(uploaded.prompts[0]).toEqual({ ...prompt, id: 'file://prompt.txt' });
      expect(mockFetch.mock.calls[0][1].body).not.toContain('/home/alice');
      expect(mockEval.config.prompts).toEqual(prompts);
      expect(prompt.id).toBe('file:///home/alice/project/first/prompt.txt');
    });

    it('preserves literal file URLs in processed prompt content and labels', async () => {
      const prompt = {
        id: 'file:///home/alice/project/prompt.txt',
        raw: 'file:///literal/prompt.txt',
        label: 'file:///literal/label.txt',
        provider: 'echo',
      };
      mockEval.config = { prompts: [prompt] };
      mockEval.prompts = [prompt];
      mockEval.fetchResultsBatched = vi.fn().mockImplementation(async function* () {
        yield [{ id: 'row', prompt }];
      });
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: async () => ({ id: mockEval.id }) })
        .mockResolvedValueOnce({ ok: true, json: async () => ({}) });

      await createShareableUrl(mockEval as Eval);

      const config = JSON.parse(mockFetch.mock.calls[0][1].body);
      const [row] = JSON.parse(mockFetch.mock.calls[1][1].body);
      for (const projected of [config.config.prompts[0], config.prompts[0], row.prompt]) {
        expect(projected).toMatchObject({ ...prompt, id: 'file://prompt.txt' });
      }
      expect(prompt.id).toBe('file:///home/alice/project/prompt.txt');
    });

    it('honors saved strip flags when sharing outside the evaluation scope', async () => {
      const { getEnvBool } = await vi.importActual<typeof import('../src/envars')>('../src/envars');
      vi.mocked(envars.getEnvBool).mockImplementation(getEnvBool);
      vi.stubEnv('PROMPTFOO_STRIP_TEST_VARS', 'false');
      vi.stubEnv('PROMPTFOO_STRIP_METADATA', 'false');
      vi.stubEnv('PROMPTFOO_STRIP_RESPONSE_OUTPUT', 'false');
      const grader = { id: 'echo', prompts: ['private-nested-selector'] };
      const testCase = {
        options: { provider: { text: grader } },
        vars: { input: 'private-input' },
        metadata: { note: 'private-note' },
        providerOutput: 'private-output',
      };
      const provider = {
        id: () => 'echo',
        callApi: vi.fn(),
        prompts: ['private-provider-selector'],
      };
      const providerPromptMap = { echo: ['private-explicit-selector'] };
      const config = {
        providerPromptMap,
        providers: [{ id: provider.id(), prompts: [...provider.prompts] }],
        env: {
          PROMPTFOO_STRIP_PROMPT_TEXT: 'true',
          PROMPTFOO_STRIP_TEST_VARS: 'true',
          PROMPTFOO_STRIP_METADATA: 'true',
          PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'true',
        },
        tests: [testCase],
      };
      mockEval.config = config;
      mockEval.getTraces = vi.fn().mockResolvedValue([
        {
          metadata: { note: 'private-trace-note' },
          spans: [
            {
              attributes: {
                'promptfoo.request.body': 'private-trace-request',
                'promptfoo.response.body': 'private-trace-response',
                operation: 'provider-call',
              },
            },
          ],
        },
      ]);
      mockEval.prompts = [{ raw: 'private-prompt', label: 'public', provider: 'echo' }];
      mockEval.fetchResultsBatched = vi.fn().mockImplementation(async function* () {
        yield [
          {
            id: 'row',
            testCase,
            provider,
            prompt: { raw: 'Hello', label: 'Greeting', config: { provider: grader } },
            gradingResult: {
              pass: true,
              score: 1,
              reason: 'ok',
              assertion: { type: 'equals', value: 'ok', provider: grader },
            },
          },
        ];
      });
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: async () => ({ id: mockEval.id }) })
        .mockResolvedValueOnce({ ok: true, json: async () => ({}) });
      try {
        await createShareableUrl(mockEval as Eval);
        expect(mockFetch).toHaveBeenCalledTimes(2);
        for (const [, options] of mockFetch.mock.calls) {
          expect(options.body).not.toContain('private-');
        }
        expect(JSON.parse(mockFetch.mock.calls[0][1].body).traces).toEqual([
          { spans: [{ attributes: { operation: 'provider-call' } }] },
        ]);
        expect(grader.prompts).toEqual(['private-nested-selector']);
        expect(provider.prompts).toEqual(['private-provider-selector']);
        expect(mockEval.config).toMatchObject({ providerPromptMap });
        expect(
          JSON.parse(mockFetch.mock.calls[0][1].body).config.providerPromptMap,
        ).toBeUndefined();
        expect(mockEval.config.providers).toEqual([
          { id: 'echo', prompts: ['private-provider-selector'] },
        ]);
        expect(testCase.vars.input).toBe('private-input');
        expect(getEnvBool('PROMPTFOO_STRIP_TEST_VARS')).toBe(false);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('redacts gateway URL credentials from shared config without changing the live provider', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      const gateway = 'https://gateway.example/v1?tenantClientSecret=short-private-value';
      mockEval.config = {
        basePath: '/home/alice/private-project',
        providers: [{ id: 'openai:chat:test', config: { apiBaseUrl: gateway } }],
        metadata: { documentationUrl: 'HTTPS://Docs.Example?version=2' },
      };
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: async () => ({ id: mockEval.id }) })
        .mockResolvedValueOnce({ ok: true, json: async () => ({}) });
      await createShareableUrl(mockEval as Eval);
      const request = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(JSON.stringify(request.config)).not.toContain('short-private-value');
      expect(request.config.providers[0].config.apiBaseUrl).toContain('%5BREDACTED%5D');
      expect(request.config.metadata.documentationUrl).toBe('HTTPS://Docs.Example?version=2');
      expect(request.config).not.toHaveProperty('basePath');
      expect(mockEval.config.basePath).toBe('/home/alice/private-project');
      expect(JSON.stringify(mockEval.config)).toContain(gateway);
    });

    it('redacts Azure Blob SAS tokens from the shared eval config', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      mockEval.config = {
        tests: 'az://account/container/tests.yaml?sp=r&sig=azure-secret',
      };

      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ id: mockEval.id }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({}),
        });

      await createShareableUrl(mockEval as Eval);

      const requestBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(requestBody.config.tests).toBe(
        'az://account/container/tests.yaml?sp=r&sig=%5BREDACTED%5D',
      );
      expect(mockFetch.mock.calls[0][1].body).not.toContain('azure-secret');
    });

    it.each([false, true])(
      'removes in-memory tracing credentials before sharing with cloud enabled: %s',
      async (cloudEnabled) => {
        vi.mocked(cloudConfig.isEnabled).mockReturnValue(cloudEnabled);
        vi.mocked(cloudConfig.getAppUrl).mockReturnValue('https://app.example.com');
        vi.mocked(cloudConfig.getApiHost).mockReturnValue('https://api.example.com');
        vi.mocked(cloudConfig.getCurrentTeamId).mockReturnValue('team-456');
        mockEval.config = {
          env: { TEMPO_REFERENCE: 'nested-secret', SAFE_REGION: 'us-west-2' },
          tracing: {
            enabled: true,
            provider: {
              id: 'tempo',
              endpoint: 'https://tempo.example.com/tempo?opaque=endpoint-secret',
              auth: {
                username: 'trace-reader',
                password: 'runtime-password',
                token: 'runtime-token',
              },
              headers: {
                Authorization: 'Bearer runtime-header',
                'X-Tempo-Reader': 'tiny',
                'X-Honeycomb-Team': '{{ env.TEMPO_REFERENCE }}',
                'X-Scope-OrgID': 'tenant-a',
              },
            },
          },
        };
        mockFetch
          .mockResolvedValueOnce({
            ok: true,
            json: () => Promise.resolve({ id: mockEval.id }),
          })
          .mockResolvedValueOnce({
            ok: true,
            json: () => Promise.resolve({}),
          });

        await createShareableUrl(mockEval as Eval);

        const requestBody = mockFetch.mock.calls[0][1].body;
        const sharedConfig = JSON.parse(requestBody).config;
        expect(sharedConfig.tracing.provider).toEqual({
          id: 'tempo',
          endpoint: 'https://tempo.example.com/tempo',
          auth: { username: 'trace-reader' },
          headers: {
            'X-Honeycomb-Team': '{{ env.TEMPO_REFERENCE }}',
            'X-Scope-OrgID': 'tenant-a',
          },
        });
        expect(sharedConfig.env).toEqual({ SAFE_REGION: 'us-west-2' });
        for (const secret of [
          'endpoint-secret',
          'runtime-password',
          'runtime-token',
          'runtime-header',
          'nested-secret',
          '"tiny"',
        ]) {
          expect(requestBody).not.toContain(secret);
        }
        expect(mockEval.config.tracing?.provider?.headers?.['X-Tempo-Reader']).toBe('tiny');
      },
    );

    it('includes eval tags in the shared config payload', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      mockEval.config = {
        tags: {
          'ci.run-id': '123',
          'git.sha': 'abc123',
        },
      };

      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ id: mockEval.id }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({}),
        });

      await createShareableUrl(mockEval as Eval);

      const requestBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(requestBody.config.tags).toEqual({
        'ci.run-id': '123',
        'git.sha': 'abc123',
      });
    });

    it('sends eval with trace data when traces are available', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
      vi.mocked(cloudConfig.getAppUrl).mockReturnValue('https://app.example.com');
      vi.mocked(cloudConfig.getApiHost).mockReturnValue('https://api.example.com');
      vi.mocked(cloudConfig.getApiKey).mockReturnValue('mock-api-key');
      vi.mocked(cloudConfig.getCurrentTeamId).mockReturnValue(undefined);

      const mockEvalWithTraces = buildMockEval();
      const mockTraces = [
        {
          traceId: 'trace-123',
          evaluationId: mockEvalWithTraces.id as string,
          testCaseId: 'test-case-1',
          metadata: { test: 'metadata' },
          spans: [
            {
              spanId: 'span-1',
              name: 'Test Span',
              startTime: 1000,
              endTime: 2000,
              statusCode: 1,
            },
          ],
        },
      ];
      mockEvalWithTraces.getTraces = vi.fn().mockResolvedValue(mockTraces);

      // Mock the initial eval send
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ id: 'mock-eval-id' }),
      });
      // Mock the chunk send
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({}),
      });

      await createShareableUrl(mockEvalWithTraces as Eval);

      // Verify traces are included in the initial request
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/v1/results',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"traces":['),
        }),
      );

      // Verify trace data structure is correct
      const firstCall = mockFetch.mock.calls[0];
      const requestBody = JSON.parse(firstCall[1].body);
      expect(requestBody.traces).toHaveLength(1);
      expect(requestBody.traces[0]).toMatchObject({
        traceId: 'trace-123',
        evaluationId: mockEvalWithTraces.id,
        testCaseId: 'test-case-1',
        metadata: { test: 'metadata' },
      });
      expect(requestBody.traces[0].spans).toHaveLength(1);
      expect(requestBody.traces[0].spans[0]).toMatchObject({
        spanId: 'span-1',
        name: 'Test Span',
        startTime: 1000,
        endTime: 2000,
        statusCode: 1,
      });
    });

    it('sends eval with empty traces array when no traces are available', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
      vi.mocked(cloudConfig.getAppUrl).mockReturnValue('https://app.example.com');
      vi.mocked(cloudConfig.getApiHost).mockReturnValue('https://api.example.com');
      vi.mocked(cloudConfig.getApiKey).mockReturnValue('mock-api-key');
      vi.mocked(cloudConfig.getCurrentTeamId).mockReturnValue(undefined);

      const mockEvalNoTraces = buildMockEval();
      mockEvalNoTraces.getTraces = vi.fn().mockResolvedValue([]);

      // Mock the initial eval send
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ id: 'mock-eval-id' }),
      });
      // Mock the chunk send
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({}),
      });

      await createShareableUrl(mockEvalNoTraces as Eval);

      // Verify empty traces array is included
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/v1/results',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"traces":[]'),
        }),
      );

      const firstCall = mockFetch.mock.calls[0];
      const requestBody = JSON.parse(firstCall[1].body);
      expect(requestBody.traces).toEqual([]);
    });

    it('handles getTraces errors gracefully', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
      vi.mocked(cloudConfig.getAppUrl).mockReturnValue('https://app.example.com');
      vi.mocked(cloudConfig.getApiHost).mockReturnValue('https://api.example.com');
      vi.mocked(cloudConfig.getApiKey).mockReturnValue('mock-api-key');
      vi.mocked(cloudConfig.getCurrentTeamId).mockReturnValue(undefined);

      const mockEvalTracesError = buildMockEval();
      mockEvalTracesError.getTraces = vi
        .fn()
        .mockRejectedValue(new Error('Failed to fetch traces'));

      const result = await createShareableUrl(mockEvalTracesError as Eval);

      // Should return null when an error occurs
      expect(result).toBeNull();
    });
  });

  it('creates URL with custom domain from environment variables', async () => {
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);

    const customDomain = 'https://my-custom-instance.com';
    vi.mocked(envars.getEnvString).mockImplementation((key: string) => {
      if (key === 'PROMPTFOO_REMOTE_APP_BASE_URL') {
        return customDomain;
      }
      return '';
    });

    const mockEval = buildMockEval();

    // Mock the initial eval send
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ id: mockEval.id }),
    });
    // Mock the chunk send
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({}),
    });

    const result = await createShareableUrl(mockEval as Eval);

    expect(result).toBe(`${customDomain}/eval/?evalId=${mockEval.id}`);
  });
});

describe('adaptive chunk retry', () => {
  let mockEval: Partial<Eval>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(envars.getEnvString).mockImplementation((_key: string) => '');
    vi.mocked(envars.isCI).mockReturnValue(false);
    vi.mocked(envars.getEnvBool).mockReturnValue(false);
    mockFetch.mockReset();
    process.stdout.isTTY = false;

    vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
    vi.mocked(cloudConfig.getAppUrl).mockReturnValue('https://app.example.com');
    vi.mocked(cloudConfig.getApiHost).mockReturnValue('https://api.example.com');
    vi.mocked(cloudConfig.getApiKey).mockReturnValue('mock-api-key');
    vi.mocked(cloudConfig.getCurrentTeamId).mockReturnValue(undefined);
    vi.mocked(getUserEmail).mockReturnValue('test@example.com');
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('splits chunk on 413 Payload Too Large and retries', async () => {
    // Create an eval with 4 results
    const results = [{ id: '1' }, { id: '2' }, { id: '3' }, { id: '4' }] as EvalResult[];
    mockEval = {
      ...buildMockEval(),
      results,
      getTotalResultRowCount: vi.fn().mockResolvedValue(4),
      fetchResultsBatched: vi.fn().mockImplementation(() => {
        let called = false;
        return {
          next: async () => {
            if (!called) {
              called = true;
              return { done: false, value: results };
            }
            return { done: true, value: undefined };
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        };
      }),
    };

    // Mock responses:
    // 1. Initial eval send - success
    // 2. First chunk (4 results) - 413 error
    // 3. First half (2 results) - success
    // 4. Second half (2 results) - success
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ id: 'mock-eval-id' }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 413,
        statusText: 'Payload Too Large',
        text: () => Promise.resolve('Payload too large'),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({}),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({}),
      });

    const result = await createShareableUrl(mockEval as Eval);

    expect(result).toBe('https://app.example.com/eval/mock-eval-id');
    // 1 initial + 3 chunk attempts (1 failed + 2 successful splits)
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it('splits chunk on network timeout (fetch failed) and retries', async () => {
    const results = [{ id: '1' }, { id: '2' }] as EvalResult[];
    mockEval = {
      ...buildMockEval(),
      results,
      getTotalResultRowCount: vi.fn().mockResolvedValue(2),
      fetchResultsBatched: vi.fn().mockImplementation(() => {
        let called = false;
        return {
          next: async () => {
            if (!called) {
              called = true;
              return { done: false, value: results };
            }
            return { done: true, value: undefined };
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        };
      }),
    };

    // Mock responses:
    // 1. Initial eval send - success
    // 2. First chunk (2 results) - network timeout
    // 3. First half (1 result) - success
    // 4. Second half (1 result) - success
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ id: 'mock-eval-id' }),
      })
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({}),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({}),
      });

    const result = await createShareableUrl(mockEval as Eval);

    expect(result).toBe('https://app.example.com/eval/mock-eval-id');
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it('fails when single result is too large', async () => {
    const results = [{ id: '1' }] as EvalResult[];
    mockEval = {
      ...buildMockEval(),
      results,
      getTotalResultRowCount: vi.fn().mockResolvedValue(1),
      fetchResultsBatched: vi.fn().mockImplementation(() => {
        let called = false;
        return {
          next: async () => {
            if (!called) {
              called = true;
              return { done: false, value: results };
            }
            return { done: true, value: undefined };
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        };
      }),
    };

    // Initial eval send succeeds, but single result is too large, then rollback
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ id: 'mock-eval-id' }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 413,
        statusText: 'Payload Too Large',
        text: () => Promise.resolve('Payload too large'),
      })
      .mockResolvedValueOnce({
        ok: true, // rollback succeeds
      });

    // Should return null (rollback is attempted)
    const result = await createShareableUrl(mockEval as Eval);
    expect(result).toBeNull();
  });

  it('throws on unknown errors without retry', async () => {
    const results = [{ id: '1' }, { id: '2' }] as EvalResult[];
    mockEval = {
      ...buildMockEval(),
      results,
      getTotalResultRowCount: vi.fn().mockResolvedValue(2),
      fetchResultsBatched: vi.fn().mockImplementation(() => {
        let called = false;
        return {
          next: async () => {
            if (!called) {
              called = true;
              return { done: false, value: results };
            }
            return { done: true, value: undefined };
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        };
      }),
    };

    // Initial success, then server error (not 413), then rollback
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ id: 'mock-eval-id' }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        text: () => Promise.resolve('Server error'),
      })
      .mockResolvedValueOnce({
        ok: true, // rollback succeeds
      });

    const result = await createShareableUrl(mockEval as Eval);

    // Should fail without retrying (unknown error type)
    expect(result).toBeNull();
    // 3 calls: initial + one failed chunk + rollback (no retry for 500)
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });
});

describe('hasEvalBeenShared', () => {
  beforeAll(() => {
    mockFetch.mockReset();
  });

  beforeEach(() => {
    // Setup cloudConfig mocks for team-scoped checking
    vi.mocked(cloudConfig.getCurrentOrganizationId).mockReturnValue('org-123');
    vi.mocked(cloudConfig.getCurrentTeamId).mockReturnValue('team-456');
  });

  it('returns true if the server does not return 404', async () => {
    const mockEval: Partial<Eval> = {
      config: {},
      id: randomUUID(),
    };

    vi.mocked(makeRequest).mockResolvedValue({ status: 200 } as Response);

    const result = await hasEvalBeenShared(mockEval as Eval);
    expect(result).toBe(true);
    // Verify teamId is passed in the request URL
    expect(makeRequest).toHaveBeenCalledWith(
      expect.stringContaining('teamId=team-456'),
      'GET',
      undefined,
      cloudConfig.getRequestConfig(),
    );
  });

  it('checks the runtime team for a server-issued unified config', async () => {
    const mockEval: Partial<Eval> = {
      config: {
        metadata: {
          configId: 'org-scoped-template',
          teamId: 'runtime-team',
        },
      },
      id: randomUUID(),
    };

    vi.mocked(makeRequest).mockResolvedValue({ status: 200 } as Response);

    const result = await hasEvalBeenShared(mockEval as Eval);

    expect(result).toBe(true);
    expect(makeRequest).toHaveBeenCalledWith(
      expect.stringContaining('teamId=runtime-team'),
      'GET',
      undefined,
      cloudConfig.getRequestConfig(),
    );
    expect(makeRequest).not.toHaveBeenCalledWith(
      expect.stringContaining('teamId=team-456'),
      'GET',
      undefined,
      cloudConfig.getRequestConfig(),
    );
  });

  it('ignores unverified metadata team context', async () => {
    const mockEval: Partial<Eval> = {
      config: {
        metadata: {
          teamId: 'unverified-team',
        },
      },
      id: randomUUID(),
    };

    vi.mocked(makeRequest).mockResolvedValue({ status: 200 } as Response);

    const result = await hasEvalBeenShared(mockEval as Eval);

    expect(result).toBe(true);
    expect(makeRequest).toHaveBeenCalledWith(
      expect.stringContaining('teamId=team-456'),
      'GET',
      undefined,
      cloudConfig.getRequestConfig(),
    );
    expect(makeRequest).not.toHaveBeenCalledWith(
      expect.stringContaining('teamId=unverified-team'),
      'GET',
      undefined,
      cloudConfig.getRequestConfig(),
    );
  });

  it('returns false if the server returns 404', async () => {
    const mockEval: Partial<Eval> = {
      config: {},
      id: randomUUID(),
    };

    vi.mocked(makeRequest).mockResolvedValue({ status: 404 } as Response);

    const result = await hasEvalBeenShared(mockEval as Eval);
    expect(result).toBe(false);
  });

  it('makes request without teamId when no current team is set', async () => {
    vi.mocked(cloudConfig.getCurrentTeamId).mockReturnValue(undefined);

    const mockEval: Partial<Eval> = {
      config: {},
      id: randomUUID(),
    };

    vi.mocked(makeRequest).mockResolvedValue({ status: 200 } as Response);

    const result = await hasEvalBeenShared(mockEval as Eval);
    expect(result).toBe(true);
    // Verify request is made without teamId
    expect(makeRequest).toHaveBeenCalledWith(
      expect.not.stringContaining('teamId='),
      'GET',
      undefined,
      cloudConfig.getRequestConfig(),
    );
  });
});
