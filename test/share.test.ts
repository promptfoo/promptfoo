import { randomUUID } from 'node:crypto';

import { inArray } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetBlobStorageProvider, setBlobStorageProvider } from '../src/blobs';
import * as blobExtractor from '../src/blobs/extractor';
import { uploadBlobRemote } from '../src/blobs/remoteUpload';
import {
  createRemoteBlobUploadCache,
  RemoteBlobUploadCache,
  recordResultBlobRefsForShare,
  uploadRecordedResultBlobRefsForShare,
  uploadTraceBlobRefsForShare,
} from '../src/blobs/shareUpload';
import * as constants from '../src/constants';
import { getDb } from '../src/database';
import { blobAssetsTable, blobReferencesTable, evalsTable } from '../src/database/tables';
import * as envars from '../src/envars';
import { getUserEmail } from '../src/globalConfig/accounts';
import { cloudConfig } from '../src/globalConfig/cloud';
import logger from '../src/logger';
import { runDbMigrations } from '../src/migrate';
import {
  createShareableModelAuditUrl,
  createShareableUrl,
  determineShareDomain,
  hasEvalBeenShared,
  hasModelAuditBeenShared,
  isSharingEnabled,
  stripAuthFromUrl,
} from '../src/share';
import { makeRequest } from '../src/util/cloud';
import { inlineBlobRefsForShare } from '../src/util/inlineBlobsForShare';

import type { BlobStorageProvider } from '../src/blobs';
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
vi.mock('../src/blobs/shareUpload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/blobs/shareUpload')>();
  return {
    ...actual,
    createRemoteBlobUploadCache: vi.fn(),
    recordResultBlobRefsForShare: vi.fn(),
    uploadRecordedResultBlobRefsForShare: vi.fn(),
    uploadTraceBlobRefsForShare: vi.fn(),
  };
});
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
  checkCloudPermissions: vi.fn().mockResolvedValue(undefined),
  getOrgContext: vi.fn().mockResolvedValue(null),
}));

vi.mock('../src/envars', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/envars')>()),
  getEnvBool: vi.fn((key: string) => key === 'IS_TESTING'),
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
    expect(makeRequest).toHaveBeenCalledWith('model-audits/scan-123?teamId=team-456', 'GET');
  });
});

describe('createShareableUrl', () => {
  beforeAll(async () => {
    await runDbMigrations();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(envars.getEnvString).mockImplementation((_key: string) => '');
    vi.mocked(envars.isCI).mockReturnValue(false);
    vi.mocked(envars.getEnvBool).mockReturnValue(false);
    vi.mocked(constants.getShareApiBaseUrl).mockReturnValue('https://api.promptfoo.app');
    vi.mocked(constants.getDefaultShareViewBaseUrl).mockReturnValue('https://promptfoo.app');
    vi.mocked(constants.getShareViewBaseUrl).mockReturnValue('https://promptfoo.app');
    vi.mocked(createRemoteBlobUploadCache).mockReturnValue(new RemoteBlobUploadCache());
    vi.mocked(uploadRecordedResultBlobRefsForShare).mockResolvedValue(undefined);
    vi.mocked(uploadTraceBlobRefsForShare).mockResolvedValue(undefined);
    mockFetch.mockReset();
    // Mock process.stdout.isTTY
    process.stdout.isTTY = false;
  });

  it('does not initialize remote blob uploads when sharing is globally disabled', async () => {
    vi.mocked(envars.getEnvBool).mockImplementation((key) => key === 'PROMPTFOO_DISABLE_SHARING');

    await expect(createShareableUrl(buildMockEval() as Eval)).resolves.toBeNull();

    expect(createRemoteBlobUploadCache).not.toHaveBeenCalled();
    expect(uploadRecordedResultBlobRefsForShare).not.toHaveBeenCalled();
    expect(uploadTraceBlobRefsForShare).not.toHaveBeenCalled();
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

    await createShareableUrl(mockEval as Eval);

    const requestBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(requestBody.config.metadata).toMatchObject({
      configId: 'org-scoped-template',
      teamId: 'provider-team',
    });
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

    it('uploads local blob refs after result chunks for a previously unshared eval', async () => {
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
      } as unknown as EvalResult;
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
      vi.mocked(uploadRecordedResultBlobRefsForShare).mockImplementation(async () => {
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

      expect(mockFetch).toHaveBeenCalledTimes(2);
      releaseUpload?.();

      await expect(sharePromise).resolves.toBe('https://app.example.com/eval/manual-share-id');
      expect(recordResultBlobRefsForShare).toHaveBeenCalledWith(
        result,
        expect.any(Map),
        {
          localEvalId: mockEval.id,
          promptIdx: 2,
          remoteEvalId: 'manual-share-id',
          testIdx: 1,
        },
        result,
      );
      expect(uploadRecordedResultBlobRefsForShare).toHaveBeenCalledWith(expect.any(Map), undefined);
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
      expect(result).toBe(`https://promptfoo.app/eval/${mockEval.id}`);
    });

    it('shares without traces when an older self-hosted server lacks the trace endpoint', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      mockEval.getTraces = vi.fn().mockResolvedValue([
        {
          traceId: 'trace-from-newer-client',
          evaluationId: mockEval.id as string,
          testCaseId: 'test-case-1',
          metadata: {},
          spans: [],
        },
      ]);

      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ id: mockEval.id }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({}),
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 404,
          statusText: 'Not Found',
          text: () => Promise.resolve(`Cannot POST /api/eval/${mockEval.id}/traces`),
        });

      const result = await createShareableUrl(mockEval as Eval, { silent: true });

      expect(result).toBe(`https://promptfoo.app/eval/${mockEval.id}`);
      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(mockFetch.mock.calls[2][0]).toMatch(new RegExp(`/api/eval/${mockEval.id}/traces$`));
      expect(mockFetch.mock.calls.every(([, options]) => options.method !== 'DELETE')).toBe(true);
      expect(uploadTraceBlobRefsForShare).not.toHaveBeenCalled();
    });

    it('redacts sensitive trace metadata before sharing', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      mockEval.getTraces = vi.fn().mockResolvedValue([
        {
          traceId: 'trace-secret',
          evaluationId: mockEval.id as string,
          testCaseId: 'test-case-1',
          metadata: { authorization: 'Bearer secret', safe: 'kept' },
          spans: [],
        },
      ]);
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ id: mockEval.id }) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) });

      await createShareableUrl(mockEval as Eval, { silent: true });

      const traceBody = JSON.parse(mockFetch.mock.calls[2][1].body);
      expect(traceBody[0].metadata).toMatchObject({
        authorization: '<redacted>',
        safe: 'kept',
      });
    });

    it('drops trace metadata that is too deeply nested to sanitize', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      const metadata: Record<string, unknown> = {};
      let nested = metadata;
      for (let depth = 0; depth < 3000; depth++) {
        nested.next = {};
        nested = nested.next as Record<string, unknown>;
      }
      mockEval.getTraces = vi.fn().mockResolvedValue([
        {
          traceId: 'trace-deep',
          evaluationId: mockEval.id as string,
          testCaseId: 'test-case-1',
          metadata,
          spans: [],
        },
      ]);
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ id: mockEval.id }) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) });

      await expect(createShareableUrl(mockEval as Eval, { silent: true })).resolves.toBe(
        `https://promptfoo.app/eval/${mockEval.id}`,
      );

      const traceBody = JSON.parse(mockFetch.mock.calls[2][1].body);
      expect(traceBody[0].metadata).toBeUndefined();
    });

    it('still rolls back when the trace endpoint reports that the new eval is missing', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      mockEval.getTraces = vi.fn().mockResolvedValue([
        {
          traceId: 'trace-for-missing-eval',
          evaluationId: mockEval.id as string,
          testCaseId: 'test-case-1',
          metadata: {},
          spans: [],
        },
      ]);

      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ id: mockEval.id }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({}),
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 404,
          statusText: 'Not Found',
          text: () => Promise.resolve('{"error":"Eval not found"}'),
        })
        .mockResolvedValueOnce({ ok: true });

      const result = await createShareableUrl(mockEval as Eval, { silent: true });

      expect(result).toBeNull();
      expect(mockFetch.mock.calls.some(([, options]) => options.method === 'DELETE')).toBe(true);
      expect(uploadRecordedResultBlobRefsForShare).not.toHaveBeenCalled();
      expect(uploadTraceBlobRefsForShare).not.toHaveBeenCalled();
    });

    it('shares without traces (no rollback) when the trace endpoint rejects a trace as invalid', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      mockEval.getTraces = vi.fn().mockResolvedValue([
        {
          traceId: 'trace-rejected-as-invalid',
          evaluationId: mockEval.id as string,
          testCaseId: 'test-case-1',
          metadata: {},
          spans: [],
        },
      ]);

      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ id: mockEval.id }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({}),
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 400,
          statusText: 'Bad Request',
          text: () => Promise.resolve('{"error":"Validation failed"}'),
        });

      const result = await createShareableUrl(mockEval as Eval, { silent: true });

      // The eval and results already uploaded successfully; a single malformed/rejected trace
      // must not discard the whole share. Best-effort traces are dropped with a warning instead.
      expect(result).toBe(`https://promptfoo.app/eval/${mockEval.id}`);
      expect(mockFetch.mock.calls.every(([, options]) => options.method !== 'DELETE')).toBe(true);
      expect(uploadTraceBlobRefsForShare).not.toHaveBeenCalled();
    });

    it('continues after a rejected trace chunk and uploads media only for accepted traces', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      const padding = 'x'.repeat(600_000);
      const traces = [0, 1, 2].map((index) => ({
        traceId: `trace-${index}`,
        evaluationId: mockEval.id as string,
        testCaseId: `test-${index}`,
        metadata: { media: `promptfoo://blob/${String(index + 1).repeat(64)}`, padding },
        spans: [],
      }));
      mockEval.getTraces = vi.fn().mockResolvedValue(traces);
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ id: mockEval.id }) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) })
        .mockResolvedValueOnce({
          ok: false,
          status: 400,
          statusText: 'Bad Request',
          text: () => Promise.resolve('{"error":"bad middle trace"}'),
        })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) });

      const result = await createShareableUrl(mockEval as Eval, { silent: true });

      expect(result).toBe(`https://promptfoo.app/eval/${mockEval.id}`);
      const traceCalls = mockFetch.mock.calls.filter(([url]) => /\/traces$/.test(url as string));
      expect(traceCalls).toHaveLength(3);
      expect(uploadTraceBlobRefsForShare).toHaveBeenCalledTimes(2);
      expect(uploadTraceBlobRefsForShare).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ testCaseId: 'test-0' }),
        expect.any(Map),
        expect.any(Object),
        expect.objectContaining({ url: expect.stringContaining('/api/blobs') }),
        expect.any(Set),
      );
      expect(uploadTraceBlobRefsForShare).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ testCaseId: 'test-2' }),
        expect.any(Map),
        expect.any(Object),
        expect.objectContaining({ url: expect.stringContaining('/api/blobs') }),
        expect.any(Set),
      );
      expect(mockFetch.mock.calls.every(([, options]) => options.method !== 'DELETE')).toBe(true);
    });

    it.each([false, true])(
      'adaptively splits traces after HTTP 413 (single trace %s)',
      async (single) => {
        vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
        const padding = 'x'.repeat(300_000);
        const traces = [0, 1].map((index) => ({
          traceId: `split-trace-${index}`,
          evaluationId: mockEval.id as string,
          testCaseId: `split-test-${index}`,
          metadata: { padding },
          spans: [],
        }));
        mockEval.getTraces = vi
          .fn()
          .mockResolvedValue(
            single
              ? [
                  {
                    ...traces[0],
                    spans: [0, 1].map((i) => ({ spanId: String(i), name: 'span', startTime: i })),
                  },
                ]
              : traces,
          );
        mockFetch
          .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ id: mockEval.id }) })
          .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) })
          .mockResolvedValueOnce({
            ok: false,
            status: 413,
            statusText: 'Payload Too Large',
            text: () => Promise.resolve('too large'),
          })
          .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) })
          .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) });

        const result = await createShareableUrl(mockEval as Eval, { silent: true });

        expect(result).toBe(`https://promptfoo.app/eval/${mockEval.id}`);
        const traceBodies = mockFetch.mock.calls
          .filter(([url]) => /\/traces$/.test(url as string))
          .map(([, options]) => JSON.parse(options.body));
        expect(traceBodies.map((body) => (single ? body[0].spans.length : body.length))).toEqual([
          2, 1, 1,
        ]);
        if (single) expect(traceBodies[2][0].metadata).toBeUndefined();
      },
    );

    it('does not split trace chunks after a network failure', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      const traces = ['first', 'second'].map((traceId) => ({
        traceId,
        evaluationId: mockEval.id as string,
        testCaseId: traceId,
        metadata: {},
        spans: [],
      }));
      mockEval.getTraces = vi.fn().mockResolvedValue(traces);
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ id: mockEval.id }) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) })
        .mockRejectedValueOnce(new TypeError('fetch failed'));

      const result = await createShareableUrl(mockEval as Eval, { silent: true });

      expect(result).toBe(`https://promptfoo.app/eval/${mockEval.id}`);
      expect(mockFetch.mock.calls.filter(([url]) => /\/traces$/.test(url as string))).toHaveLength(
        1,
      );
    });

    it('continues a split trace chunk when the first singleton is invalid', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      const padding = 'x'.repeat(300_000);
      const traces = ['bad', 'good'].map((traceId) => ({
        traceId,
        evaluationId: mockEval.id as string,
        testCaseId: `${traceId}-test`,
        metadata: { padding },
        spans: [],
      }));
      mockEval.getTraces = vi.fn().mockResolvedValue(traces);
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ id: mockEval.id }) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) })
        .mockResolvedValueOnce({
          ok: false,
          status: 400,
          statusText: 'Bad Request',
          text: () => Promise.resolve('split invalid traces'),
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 400,
          statusText: 'Bad Request',
          text: () => Promise.resolve('bad trace remains invalid'),
        })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) });

      const result = await createShareableUrl(mockEval as Eval, { silent: true });

      expect(result).toBe(`https://promptfoo.app/eval/${mockEval.id}`);
      const traceBodies = mockFetch.mock.calls
        .filter(([url]) => /\/traces$/.test(url as string))
        .map(([, options]) => JSON.parse(options.body));
      const [remoteBadTraceId, remoteGoodTraceId] = traceBodies[0].map(
        (trace: { traceId: string }) => trace.traceId,
      );
      expect(
        traceBodies.map((body) => body.map((trace: { traceId: string }) => trace.traceId)),
      ).toEqual([[remoteBadTraceId, remoteGoodTraceId], [remoteBadTraceId], [remoteGoodTraceId]]);
      expect(uploadTraceBlobRefsForShare).toHaveBeenCalledTimes(1);
      expect(uploadTraceBlobRefsForShare).toHaveBeenCalledWith(
        expect.objectContaining({ traceId: remoteGoodTraceId }),
        expect.any(Map),
        expect.any(Object),
        expect.objectContaining({ url: expect.stringContaining('/api/blobs') }),
        expect.any(Set),
      );
    });

    it('keeps every trace request within the aggregate span limit', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      const traces = Array.from({ length: 1_000 }, (_, traceIndex) => ({
        traceId: `t${traceIndex}`,
        evaluationId: mockEval.id as string,
        testCaseId: '',
        spans: Array.from({ length: 21 }, (_, spanIndex) => ({
          spanId: String(spanIndex),
          name: '',
          startTime: spanIndex,
        })),
      }));
      mockEval.getTraces = vi.fn().mockResolvedValue(traces);
      mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ id: mockEval.id }),
      });

      const result = await createShareableUrl(mockEval as Eval, { silent: true });

      expect(result).toBe(`https://promptfoo.app/eval/${mockEval.id}`);
      const traceBodies = mockFetch.mock.calls
        .filter(([url]) => /\/traces$/.test(url as string))
        .map(([, options]) => JSON.parse(options.body));
      expect(traceBodies.length).toBeGreaterThan(1);
      expect(traceBodies.flat()).toHaveLength(traces.length);
      expect(
        traceBodies.every(
          (body) =>
            body.reduce(
              (total: number, trace: { spans: unknown[] }) => total + trace.spans.length,
              0,
            ) <= 20_000,
        ),
      ).toBe(true);
    });

    it('keeps later heterogeneous traces within the target request size', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      const smallTraces = Array.from({ length: 1_000 }, (_, traceIndex) => ({
        traceId: `small-${traceIndex}`,
        evaluationId: mockEval.id as string,
        testCaseId: '',
        spans: [],
      }));
      const largeTraces = Array.from({ length: 10 }, (_, traceIndex) => ({
        traceId: `large-${traceIndex}`,
        evaluationId: mockEval.id as string,
        testCaseId: '',
        metadata: { padding: 'x'.repeat(200_000) },
        spans: [],
      }));
      mockEval.getTraces = vi.fn().mockResolvedValue([...smallTraces, ...largeTraces]);
      mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ id: mockEval.id }),
      });

      const result = await createShareableUrl(mockEval as Eval, { silent: true });

      expect(result).toBe(`https://promptfoo.app/eval/${mockEval.id}`);
      const traceRequests = mockFetch.mock.calls.filter(([url]) => /\/traces$/.test(url as string));
      expect(traceRequests.length).toBeGreaterThan(2);
      expect(
        traceRequests.every(
          ([, options]) => Buffer.byteLength(options.body, 'utf8') <= 0.9 * 1024 * 1024,
        ),
      ).toBe(true);
      expect(
        traceRequests
          .flatMap(([, options]) => JSON.parse(options.body))
          .map((trace: { traceId: string }) => trace.traceId),
      ).toHaveLength(smallTraces.length + largeTraces.length);
    });

    it('segments a trace that exceeds the per-trace span limit', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      const trace = {
        traceId: 'oversized-local-trace',
        evaluationId: mockEval.id as string,
        testCaseId: 'oversized-test',
        spans: Array.from({ length: 10_001 }, (_, spanIndex) => ({
          spanId: `span-${spanIndex}`,
          name: 'span',
          startTime: spanIndex,
        })),
      };
      mockEval.getTraces = vi.fn().mockResolvedValue([trace]);
      mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ id: mockEval.id }),
      });

      const result = await createShareableUrl(mockEval as Eval, { silent: true });

      expect(result).toBe(`https://promptfoo.app/eval/${mockEval.id}`);
      const traceBodies = mockFetch.mock.calls
        .filter(([url]) => /\/traces$/.test(url as string))
        .map(([, options]) => JSON.parse(options.body));
      expect(traceBodies).toHaveLength(2);
      expect(traceBodies.map((body) => body[0].spans.length)).toEqual([10_000, 1]);
      expect(traceBodies[0][0].traceId).toBe(traceBodies[1][0].traceId);
    });

    it('segments a trace whose spans exceed the target request size', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      const trace = {
        traceId: 'large-span-payload',
        evaluationId: mockEval.id as string,
        testCaseId: 'large-span-test',
        spans: Array.from({ length: 1_000 }, (_, spanIndex) => ({
          spanId: `span-${spanIndex}`,
          name: 'span',
          startTime: spanIndex,
          attributes: { padding: 'x'.repeat(1_000) },
        })),
      };
      mockEval.getTraces = vi.fn().mockResolvedValue([trace]);
      mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ id: mockEval.id }),
      });

      const result = await createShareableUrl(mockEval as Eval, { silent: true });

      expect(result).toBe(`https://promptfoo.app/eval/${mockEval.id}`);
      const traceRequests = mockFetch.mock.calls.filter(([url]) => /\/traces$/.test(url as string));
      const traceBodies = traceRequests.map(([, options]) => JSON.parse(options.body));
      expect(traceBodies.length).toBeGreaterThan(1);
      expect(traceBodies.flatMap((body) => body[0].spans)).toHaveLength(trace.spans.length);
      expect(
        traceRequests.every(
          ([, options]) => Buffer.byteLength(options.body, 'utf8') <= 0.9 * 1024 * 1024,
        ),
      ).toBe(true);
    });

    it('does not expose a remote trace error body in warning logs', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      const secret = 'sk-secret-value-that-must-not-appear';
      const warnSpy = vi.spyOn(logger, 'warn');
      mockEval.getTraces = vi.fn().mockResolvedValue([
        {
          traceId: 'trace-log-safety',
          evaluationId: mockEval.id as string,
          testCaseId: 'test-log-safety',
          metadata: {},
          spans: [],
        },
      ]);
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ id: mockEval.id }) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) })
        .mockResolvedValueOnce({
          ok: false,
          status: 500,
          statusText: 'Internal Server Error',
          text: () => Promise.resolve(JSON.stringify({ apiKey: secret })),
        });

      await expect(createShareableUrl(mockEval as Eval, { silent: true })).resolves.toBe(
        `https://promptfoo.app/eval/${mockEval.id}`,
      );
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(secret);
    });

    it('ships raw blob URIs with no inlining or upload when blob storage is disabled', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      const storageSpy = vi.spyOn(blobExtractor, 'isBlobStorageEnabled').mockReturnValue(false);
      try {
        const blobUri = `promptfoo://blob/${'5'.repeat(64)}`;
        const resultRow = {
          id: 'result-no-storage',
          promptIdx: 0,
          response: { output: blobUri },
          testIdx: 0,
        } as EvalResult;
        mockEval.getTraces = vi.fn().mockResolvedValue([]);
        mockEval.getTotalResultRowCount = vi.fn().mockResolvedValue(1);
        mockEval.fetchResultsBatched = vi.fn().mockImplementation(async function* () {
          yield [resultRow];
        });

        mockFetch
          .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ id: mockEval.id }) })
          .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) });

        const result = await createShareableUrl(mockEval as Eval, { silent: true });

        expect(result).toBe(`https://promptfoo.app/eval/${mockEval.id}`);
        // No caches are created, so the raw blob URI ships as-is — neither inlined nor uploaded.
        const chunkBody = JSON.parse(mockFetch.mock.calls[1][1].body);
        expect(chunkBody[0].response.output).toBe(blobUri);
        expect(inlineBlobRefsForShare).not.toHaveBeenCalled();
        expect(recordResultBlobRefsForShare).not.toHaveBeenCalled();
        expect(uploadRecordedResultBlobRefsForShare).not.toHaveBeenCalled();
        expect(uploadTraceBlobRefsForShare).not.toHaveBeenCalled();
      } finally {
        storageSpy.mockRestore();
      }
    });

    it('still transfers existing blob refs when inline media disables new externalization', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      vi.spyOn(blobExtractor, 'isBlobStorageEnabled').mockReturnValue(false);
      vi.mocked(envars.getEnvBool).mockImplementation(
        (key, defaultValue) => key === 'PROMPTFOO_INLINE_MEDIA' || Boolean(defaultValue),
      );
      const resultRow = {
        id: 'result-inline-media',
        promptIdx: 0,
        response: { output: 'promptfoo://blob/' + '5'.repeat(64) },
        testIdx: 0,
      } as EvalResult;
      mockEval.getTotalResultRowCount = vi.fn().mockResolvedValue(1);
      mockEval.fetchResultsBatched = vi.fn().mockImplementation(async function* () {
        yield [resultRow];
      });
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ id: mockEval.id }) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) });

      await createShareableUrl(mockEval as Eval, { silent: true });

      expect(inlineBlobRefsForShare).toHaveBeenCalled();
      expect(recordResultBlobRefsForShare).toHaveBeenCalled();
    });

    it('remaps evaluation linkage for results without a trace', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      const remoteEvalId = 'remote-untraced-eval';
      const result = {
        id: 'untraced-result',
        promptIdx: 0,
        testIdx: 0,
        evaluationId: mockEval.id,
        metadata: { evaluationId: mockEval.id },
        testCase: { metadata: { evaluationId: mockEval.id } },
        response: { output: 'ok', metadata: { evaluationId: mockEval.id } },
      } as unknown as EvalResult;
      mockEval.getTotalResultRowCount = vi.fn().mockResolvedValue(1);
      mockEval.fetchResultsBatched = vi.fn().mockImplementation(async function* () {
        yield [result];
      });
      mockEval.getTraces = vi.fn().mockResolvedValue([]);
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: async () => ({ id: remoteEvalId }) })
        .mockResolvedValueOnce({ ok: true, json: async () => ({}) });
      await createShareableUrl(mockEval as Eval, { silent: true });
      const body = JSON.parse(mockFetch.mock.calls[1][1].body)[0];
      expect(body).toMatchObject({
        evaluationId: remoteEvalId,
        metadata: { evaluationId: remoteEvalId },
        testCase: { metadata: { evaluationId: remoteEvalId } },
        response: { metadata: { evaluationId: remoteEvalId } },
      });
      expect(body.traceId).toBeUndefined();
      expect(result.evaluationId).toBe(mockEval.id);
    });

    it('remaps trace ids so the local trace id never appears in any outbound payload', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      const localTraceId = 'a'.repeat(32);
      const localTraceparent = `00-${localTraceId}-${'b'.repeat(16)}-01`;
      const remoteEvalId = 'remote-only-eval-id';
      const linkedResult = {
        id: 'linked-result',
        promptIdx: 0,
        testIdx: 0,
        traceId: localTraceId,
        evaluationId: mockEval.id,
        metadata: {
          evaluationId: mockEval.id,
          traceId: localTraceId,
          traceparent: localTraceparent,
        },
        response: { metadata: { evaluationId: mockEval.id }, output: 'ok' },
        testCase: {
          metadata: {
            evaluationId: mockEval.id,
            traceId: localTraceId,
            traceparent: localTraceparent,
          },
        },
      } as unknown as EvalResult;
      mockEval.getTotalResultRowCount = vi.fn().mockResolvedValue(1);
      mockEval.fetchResultsBatched = vi.fn().mockImplementation(async function* () {
        yield [linkedResult];
      });
      mockEval.getTraces = vi.fn().mockResolvedValue([
        {
          traceId: localTraceId,
          evaluationId: mockEval.id as string,
          testCaseId: 'test-case-1',
          metadata: {
            evaluationId: mockEval.id,
            traceId: localTraceId,
            traceparent: localTraceparent,
          },
          spans: [
            {
              spanId: 'span-1',
              name: 'provider',
              startTime: 1,
              attributes: {
                'evaluation.id': mockEval.id,
                'promptfoo.eval.id': mockEval.id,
                'promptfoo.trace_id': localTraceId,
                traceparent: localTraceparent,
              },
            },
          ],
        },
      ]);

      mockFetch
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ id: remoteEvalId }) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) });

      const result = await createShareableUrl(mockEval as Eval, { silent: true });

      expect(result).toBe(`https://promptfoo.app/eval/${remoteEvalId}`);
      // Core #9664 invariant: the local trace id is remapped out of everything sent to the remote.
      const allBodies = mockFetch.mock.calls.map(([, options]) => options.body ?? '').join('\n');
      expect(allBodies).not.toContain(localTraceId);
      // The trace endpoint still received a (freshly remapped) trace id.
      const traceCall = mockFetch.mock.calls.find(([url]) => /\/traces$/.test(url as string));
      expect(traceCall).toBeDefined();
      const traceBody = JSON.parse((traceCall as [string, { body: string }])[1].body);
      expect(traceBody[0].traceId).not.toBe(localTraceId);
      expect(traceBody[0].traceId).toMatch(/^[a-f0-9]{32}$/);
      expect(traceBody[0].metadata).toMatchObject({
        evaluationId: remoteEvalId,
        traceId: traceBody[0].traceId,
      });
      expect(traceBody[0].spans[0].attributes).toMatchObject({
        'evaluation.id': remoteEvalId,
        'promptfoo.eval.id': remoteEvalId,
        'promptfoo.trace_id': traceBody[0].traceId,
        traceparent: `00-${traceBody[0].traceId}-${'b'.repeat(16)}-01`,
      });
      const resultBody = JSON.parse(mockFetch.mock.calls[1][1].body)[0];
      expect(resultBody).toMatchObject({
        evaluationId: remoteEvalId,
        traceId: traceBody[0].traceId,
      });
      expect(resultBody.metadata.evaluationId).toBe(remoteEvalId);
      expect(resultBody.testCase.metadata.evaluationId).toBe(remoteEvalId);
      expect(resultBody.response.metadata.evaluationId).toBe(remoteEvalId);
    });

    it('expands result coordinates once when an inlined blob appears in multiple traces', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      vi.mocked(envars.getEnvBool).mockImplementation((_key, fallback) => Boolean(fallback));
      const uploads = await vi.importActual<typeof import('../src/blobs/shareUpload')>(
        '../src/blobs/shareUpload',
      );
      const inline = await vi.importActual<typeof import('../src/util/inlineBlobsForShare')>(
        '../src/util/inlineBlobsForShare',
      );
      vi.mocked(createRemoteBlobUploadCache).mockImplementation(
        uploads.createRemoteBlobUploadCache,
      );
      vi.mocked(recordResultBlobRefsForShare).mockImplementation(
        uploads.recordResultBlobRefsForShare,
      );
      vi.mocked(uploadRecordedResultBlobRefsForShare).mockImplementation(
        uploads.uploadRecordedResultBlobRefsForShare,
      );
      vi.mocked(inlineBlobRefsForShare).mockImplementation(inline.inlineBlobRefsForShare);

      const sharedHash = 'a'.repeat(64);
      const resultOnlyHash = 'b'.repeat(64);
      const sharedUri = `promptfoo://blob/${sharedHash}`;
      let enumerateContexts: ReturnType<typeof vi.spyOn> | undefined;
      vi.mocked(uploadTraceBlobRefsForShare).mockImplementation(
        (value, cache, context, target, uploadedResultHashes) => {
          expect(cache.resultContexts.has(resultOnlyHash)).toBe(false);
          enumerateContexts ??= vi.spyOn(cache.resultContexts.get(sharedHash)!, 'values');
          return uploads.uploadTraceBlobRefsForShare(
            value,
            cache,
            context,
            target,
            uploadedResultHashes,
          );
        },
      );
      const row = {
        id: 'inline-result',
        promptIdx: 0,
        testIdx: 2,
        response: { output: `${sharedUri} promptfoo://blob/${resultOnlyHash}` },
      } as EvalResult;
      mockEval.fetchResultsBatched = vi.fn().mockImplementation(async function* () {
        yield [row, { ...row, id: 'second-result', promptIdx: 1 }];
      });
      mockEval.getTotalResultRowCount = vi.fn().mockResolvedValue(2);
      mockEval.getTraces = vi.fn().mockResolvedValue(
        [0, 1].map((index) => ({
          traceId: `inline-trace-${index}`,
          evaluationId: mockEval.id,
          testCaseId: 'inline-result',
          metadata: { image: sharedUri },
          spans: [],
        })),
      );
      mockFetch.mockResolvedValue({ ok: true, json: async () => ({ id: 'shared-inline-eval' }) });
      const authorized = vi.spyOn(await import('../src/blobs'), 'getShareAuthorizedBlob');
      authorized.mockImplementation(async (hash) => ({
        data: Buffer.from(hash),
        metadata: {
          createdAt: '2026-06-10T00:00:00.000Z',
          key: hash,
          mimeType: 'image/png',
          provider: 'fixture',
          sizeBytes: 64,
        },
      }));
      const upload = vi.spyOn(await import('../src/blobs/remoteUpload'), 'uploadBlobRemote');
      upload.mockResolvedValue({
        deduplicated: false,
        ref: {
          uri: sharedUri,
          hash: sharedHash,
          mimeType: 'image/png',
          sizeBytes: 64,
          provider: 'fixture',
        },
      });
      try {
        await createShareableUrl(mockEval as Eval, { silent: true });
        const [sent] = JSON.parse(mockFetch.mock.calls[1][1].body);
        expect(sent.response.output).not.toContain('promptfoo://blob/');
        expect(enumerateContexts).toHaveBeenCalledOnce();
        expect(upload).toHaveBeenCalledTimes(2);
        expect(upload).toHaveBeenNthCalledWith(
          1,
          Buffer.from(sharedHash),
          'image/png',
          {
            evalId: 'shared-inline-eval',
            kind: 'image',
            location: 'share',
            promptIdx: 0,
            testIdx: 2,
          },
          expect.any(Object),
        );
        expect(upload).toHaveBeenNthCalledWith(
          2,
          Buffer.from(sharedHash),
          'image/png',
          expect.objectContaining({ promptIdx: 1, testIdx: 2 }),
          expect.any(Object),
        );
      } finally {
        authorized.mockRestore();
        upload.mockRestore();
      }
    });

    it('inlines authorized result blobs and separately transfers authorized trace blobs', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      vi.mocked(envars.getEnvBool).mockImplementation((_key, defaultValue) =>
        Boolean(defaultValue),
      );

      const actualInlineModule = await vi.importActual<
        typeof import('../src/util/inlineBlobsForShare')
      >('../src/util/inlineBlobsForShare');
      vi.mocked(inlineBlobRefsForShare).mockImplementation(
        actualInlineModule.inlineBlobRefsForShare,
      );

      const authorizedHash = '1'.repeat(64);
      const copiedHash = '2'.repeat(64);
      const resultHash = '6'.repeat(64);
      const authorizedUri = `promptfoo://blob/${authorizedHash}`;
      const copiedUri = `promptfoo://blob/${copiedHash}`;
      const resultUri = `promptfoo://blob/${resultHash}`;
      const authorizedBytes = Buffer.from('authorized-trace-bytes');
      const copiedBytes = Buffer.from('sensitive-other-eval-bytes');
      const resultBytes = Buffer.from('authorized-result-bytes');
      const bytesByHash: Record<string, Buffer> = {
        [authorizedHash]: authorizedBytes,
        [copiedHash]: copiedBytes,
        [resultHash]: resultBytes,
      };
      const otherEvalId = `eval-${randomUUID()}`;
      const remoteEvalId = 'shared-eval-id';
      mockEval.config = { sharing: { apiBaseUrl: 'https://self-hosted.example/promptfoo' } };
      const resultRow = {
        id: 'result-1',
        evaluationId: mockEval.id,
        promptIdx: 0,
        response: { output: `${resultUri} ${copiedUri}` },
        testIdx: 0,
        traceId: 'trace-with-media',
      } as EvalResult;

      mockEval.fetchResultsBatched = vi.fn().mockImplementation(() => {
        const iterator = {
          called: false,
          next: async () => {
            if (!iterator.called) {
              iterator.called = true;
              return { done: false, value: [resultRow] };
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
      mockEval.getTraces = vi.fn().mockResolvedValue([
        {
          traceId: 'trace-with-media',
          evaluationId: mockEval.id as string,
          testCaseId: 'test-case-1',
          metadata: { image: authorizedUri, promptIdx: 0, testIdx: 0 },
          spans: [],
        },
      ]);

      const getByHash = vi.fn<BlobStorageProvider['getByHash']>(async (hash) => ({
        data: bytesByHash[hash],
        metadata: {
          createdAt: '2026-06-10T00:00:00.000Z',
          key: hash,
          mimeType: 'image/png',
          provider: 'test-stub',
          sizeBytes: bytesByHash[hash].length,
        },
      }));
      setBlobStorageProvider({
        providerId: 'test-stub',
        store: async () => {
          throw new Error('not implemented');
        },
        getByHash,
        exists: async () => true,
        deleteByHash: async () => {},
        getUrl: async () => null,
      });

      const db = await getDb();
      await db.insert(evalsTable).values([
        { id: mockEval.id as string, config: {}, results: {} },
        { id: otherEvalId, config: {}, results: {} },
      ]);
      await db.insert(blobAssetsTable).values(
        Object.entries(bytesByHash).map(([hash, bytes]) => ({
          hash,
          mimeType: 'image/png',
          provider: 'test-stub',
          sizeBytes: bytes.length,
        })),
      );
      await db.insert(blobReferencesTable).values([
        {
          id: randomUUID(),
          blobHash: authorizedHash,
          evalId: mockEval.id as string,
          kind: 'image',
          location: 'trace.metadata',
        },
        {
          id: randomUUID(),
          blobHash: copiedHash,
          evalId: otherEvalId,
          kind: 'image',
          location: 'response.output',
        },
        {
          id: randomUUID(),
          blobHash: resultHash,
          evalId: mockEval.id as string,
          kind: 'image',
          location: 'response.output',
        },
      ]);

      vi.mocked(uploadTraceBlobRefsForShare).mockImplementation(
        async (_value, _cache, context, target) => {
          await uploadBlobRemote(
            authorizedBytes,
            'image/png',
            {
              evalId: context.remoteEvalId,
              kind: 'image',
              location: 'share',
              promptIdx: context.promptIdx,
              testIdx: context.testIdx,
            },
            target,
          );
        },
      );

      try {
        mockFetch
          .mockResolvedValueOnce({
            ok: true,
            json: () => Promise.resolve({ id: remoteEvalId }),
          })
          .mockResolvedValueOnce({
            ok: true,
            json: () => Promise.resolve({}),
          })
          .mockResolvedValueOnce({
            ok: true,
            json: () => Promise.resolve({}),
          })
          .mockResolvedValueOnce({
            ok: true,
            json: () =>
              Promise.resolve({
                deduplicated: false,
                ref: {
                  hash: authorizedHash,
                  mimeType: 'image/png',
                  provider: 'filesystem',
                  sizeBytes: authorizedBytes.length,
                  uri: authorizedUri,
                },
              }),
          });

        const result = await createShareableUrl(mockEval as Eval, { silent: true });

        expect(result).toBe(`https://promptfoo.app/eval/${remoteEvalId}`);
        const initialBody = JSON.parse(mockFetch.mock.calls[0][1].body);
        const chunkBody = JSON.parse(mockFetch.mock.calls[1][1].body);
        const traceBody = JSON.parse(mockFetch.mock.calls[2][1].body);
        const blobBody = JSON.parse(mockFetch.mock.calls[3][1].body);
        expect(initialBody.traces).toEqual([]);
        // Positive control for the results path: the same-eval blob is inlined while the
        // copied cross-eval URI in the same string is left untouched.
        expect(chunkBody[0].response.output).toBe(
          `data:image/png;base64,${resultBytes.toString('base64')} ${copiedUri}`,
        );
        expect(chunkBody[0].traceId).not.toBe('trace-with-media');
        expect(chunkBody[0].evaluationId).toBe(remoteEvalId);
        expect(traceBody[0]).toMatchObject({
          evaluationId: remoteEvalId,
          testCaseId: 'test-case-1',
          metadata: { image: authorizedUri, promptIdx: 0, testIdx: 0 },
        });
        expect(traceBody[0].traceId).toBe(chunkBody[0].traceId);
        expect(mockFetch.mock.calls[3][0]).toBe('https://self-hosted.example/promptfoo/api/blobs');
        expect(blobBody.data).toBe(authorizedBytes.toString('base64'));
        expect(blobBody.context.promptIdx).toBe(0);
        expect(blobBody.context.testIdx).toBe(0);
        expect(mockFetch.mock.calls[2][0]).toMatch(new RegExp(`/api/eval/${remoteEvalId}/traces$`));
        expect(mockFetch.mock.calls[0][1].body).not.toContain(authorizedBytes.toString('base64'));
        expect(mockFetch.mock.calls[1][1].body).not.toContain(authorizedBytes.toString('base64'));
        expect(mockFetch.mock.calls[2][1].body).not.toContain(authorizedBytes.toString('base64'));
        expect(mockFetch.mock.calls.map(([, options]) => options.body).join('\n')).not.toContain(
          copiedBytes.toString('base64'),
        );
        expect(getByHash).toHaveBeenCalledTimes(1);
        expect(getByHash).toHaveBeenCalledWith(resultHash);
        expect(uploadTraceBlobRefsForShare).toHaveBeenCalledOnce();
        expect(uploadTraceBlobRefsForShare).toHaveBeenCalledWith(
          expect.objectContaining({
            metadata: { image: authorizedUri, promptIdx: 0, testIdx: 0 },
          }),
          expect.any(Map),
          {
            localEvalId: mockEval.id,
            promptIdx: 0,
            remoteEvalId,
            testIdx: 0,
          },
          expect.objectContaining({
            url: 'https://self-hosted.example/promptfoo/api/blobs',
          }),
          expect.any(Set),
        );
      } finally {
        resetBlobStorageProvider();
        await db
          .delete(blobReferencesTable)
          .where(inArray(blobReferencesTable.evalId, [mockEval.id as string, otherEvalId]));
        await db
          .delete(blobAssetsTable)
          .where(inArray(blobAssetsTable.hash, Object.keys(bytesByHash)));
        await db
          .delete(evalsTable)
          .where(inArray(evalsTable.id, [mockEval.id as string, otherEvalId]));
      }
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
          ? vi.mocked(recordResultBlobRefsForShare).mock.calls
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

    it.each([false, true])(
      'honors saved strip flags outside the evaluation scope (cloud: %s)',
      async (cloud) => {
        vi.mocked(cloudConfig.isEnabled).mockReturnValue(cloud);
        const { getEnvBool } =
          await vi.importActual<typeof import('../src/envars')>('../src/envars');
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
            traceId: 'source-trace',
            evaluationId: mockEval.id,
            testCaseId: 'row',
            metadata: { note: 'private-trace-note' },
            spans: [
              {
                spanId: 'source-span',
                name: 'public-span',
                startTime: 1,
                endTime: 2,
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
          .mockResolvedValue({ ok: true, json: async () => ({}) });
        try {
          await createShareableUrl(mockEval as Eval);
          expect(mockFetch).toHaveBeenCalledTimes(cloud ? 2 : 3);
          for (const [, options] of mockFetch.mock.calls) {
            expect(options.body).not.toContain('private-');
          }
          const sharedTraces = cloud
            ? JSON.parse(mockFetch.mock.calls[0][1].body).traces
            : JSON.parse(mockFetch.mock.calls[2][1].body);
          expect(sharedTraces).toHaveLength(1);
          expect(sharedTraces[0].spans[0].attributes).toEqual({ operation: 'provider-call' });
          expect(sharedTraces[0]).not.toHaveProperty('metadata');
          expect(JSON.stringify(vi.mocked(uploadTraceBlobRefsForShare).mock.calls)).not.toContain(
            'private-',
          );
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
      },
    );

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
      const hash = '3'.repeat(64);
      const blobUri = `promptfoo://blob/${hash}`;
      const resultRow = {
        id: 'result-with-trace-media',
        promptIdx: 2,
        response: { output: blobUri },
        testIdx: 1,
      } as EvalResult;
      const mockTraces = [
        {
          traceId: 'trace-123',
          evaluationId: mockEvalWithTraces.id as string,
          testCaseId: 'test-case-1',
          metadata: { media: blobUri, promptIdx: 2, test: 'metadata', testIdx: 1 },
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
      mockEvalWithTraces.getTotalResultRowCount = vi.fn().mockResolvedValue(1);
      mockEvalWithTraces.fetchResultsBatched = vi.fn().mockImplementation(() => {
        const iterator = {
          called: false,
          next: async () => {
            if (!iterator.called) {
              iterator.called = true;
              return { done: false, value: [resultRow] };
            }
            return { done: true, value: undefined };
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        };
        return iterator;
      });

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
        metadata: { media: blobUri, promptIdx: 2, test: 'metadata', testIdx: 1 },
      });
      expect(requestBody.traces[0].spans).toHaveLength(1);
      expect(requestBody.traces[0].spans[0]).toMatchObject({
        spanId: 'span-1',
        name: 'Test Span',
        startTime: 1000,
        endTime: 2000,
        statusCode: 1,
      });
      expect(recordResultBlobRefsForShare).toHaveBeenCalledWith(
        resultRow,
        expect.any(Map),
        {
          localEvalId: mockEvalWithTraces.id,
          promptIdx: 2,
          remoteEvalId: 'mock-eval-id',
          testIdx: 1,
        },
        resultRow,
      );
      expect(uploadRecordedResultBlobRefsForShare).toHaveBeenCalledWith(expect.any(Map), undefined);
      expect(uploadTraceBlobRefsForShare).toHaveBeenCalledWith(
        mockTraces[0],
        expect.any(Map),
        {
          localEvalId: mockEvalWithTraces.id,
          promptIdx: 2,
          remoteEvalId: 'mock-eval-id',
          testIdx: 1,
        },
        undefined,
        expect.any(Set),
      );
      expect(createRemoteBlobUploadCache).toHaveBeenCalledTimes(1);
      const resultCache = vi.mocked(recordResultBlobRefsForShare).mock.calls[0][1];
      expect(vi.mocked(uploadRecordedResultBlobRefsForShare).mock.calls[0][0]).toBe(resultCache);
      expect(vi.mocked(uploadTraceBlobRefsForShare).mock.calls[0][1]).toBe(resultCache);
    });

    it('uploads Cloud trace blobs when result blobs use the inline override', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
      vi.mocked(cloudConfig.getAppUrl).mockReturnValue('https://app.example.com');
      vi.mocked(cloudConfig.getApiHost).mockReturnValue('https://api.example.com');
      vi.mocked(cloudConfig.getApiKey).mockReturnValue('mock-api-key');
      vi.mocked(cloudConfig.getCurrentTeamId).mockReturnValue(undefined);
      vi.mocked(envars.getEnvBool).mockImplementation((key, defaultValue) =>
        key === 'PROMPTFOO_SHARE_INLINE_BLOBS' ? true : Boolean(defaultValue),
      );

      const hash = '4'.repeat(64);
      const blobUri = `promptfoo://blob/${hash}`;
      const mockEvalWithTraces = buildMockEval();
      const resultRow = {
        id: 'result-inline-override',
        promptIdx: 4,
        response: { output: blobUri },
        testIdx: 3,
      } as EvalResult;
      const traces = [
        {
          traceId: 'trace-inline-override',
          evaluationId: mockEvalWithTraces.id as string,
          metadata: { media: blobUri },
          spans: [],
        },
      ];
      mockEvalWithTraces.getTraces = vi.fn().mockResolvedValue(traces);
      mockEvalWithTraces.getTotalResultRowCount = vi.fn().mockResolvedValue(1);
      mockEvalWithTraces.fetchResultsBatched = vi.fn().mockImplementation(async function* () {
        yield [resultRow];
      });

      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ id: 'mock-eval-id' }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({}),
        });

      await createShareableUrl(mockEvalWithTraces as Eval, { silent: true });

      const initialBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(initialBody.traces[0].metadata.media).toBe(blobUri);
      // The mock leaves the raw URI unresolved, so it must fall back to an out-of-band upload.
      expect(inlineBlobRefsForShare).toHaveBeenCalled();
      expect(recordResultBlobRefsForShare).toHaveBeenCalledWith(
        resultRow,
        expect.any(Map),
        {
          localEvalId: mockEvalWithTraces.id,
          promptIdx: 4,
          remoteEvalId: 'mock-eval-id',
          testIdx: 3,
        },
        resultRow,
      );
      expect(uploadRecordedResultBlobRefsForShare).toHaveBeenCalledWith(expect.any(Map), undefined);
      expect(uploadTraceBlobRefsForShare).toHaveBeenCalledTimes(1);
      expect(uploadTraceBlobRefsForShare).toHaveBeenCalledWith(
        traces[0],
        expect.any(Map),
        {
          localEvalId: mockEvalWithTraces.id,
          promptIdx: undefined,
          remoteEvalId: 'mock-eval-id',
          testIdx: undefined,
        },
        undefined,
        expect.any(Set),
      );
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

    it('returns null instead of throwing for a malformed self-hosted share URL', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      const invalidUrlEval = buildMockEval();
      invalidUrlEval.config = { sharing: { apiBaseUrl: 'not-a-url' } };

      await expect(
        createShareableUrl(invalidUrlEval as Eval, { silent: true }),
      ).resolves.toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('retains the shared eval when the final media phase fails unexpectedly', async () => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      vi.mocked(uploadRecordedResultBlobRefsForShare).mockRejectedValueOnce(
        new Error('unexpected planner failure'),
      );
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ id: mockEval.id }) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) });

      const result = await createShareableUrl(mockEval as Eval, { silent: true });

      expect(result).toBe(`https://promptfoo.app/eval/${mockEval.id}`);
      expect(mockFetch.mock.calls.every(([, options]) => options.method !== 'DELETE')).toBe(true);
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
    vi.mocked(createRemoteBlobUploadCache).mockReturnValue(new RemoteBlobUploadCache());
    vi.mocked(uploadRecordedResultBlobRefsForShare).mockResolvedValue(undefined);
    vi.mocked(uploadTraceBlobRefsForShare).mockResolvedValue(undefined);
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
    expect(uploadRecordedResultBlobRefsForShare).not.toHaveBeenCalled();
    expect(uploadTraceBlobRefsForShare).not.toHaveBeenCalled();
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
    expect(uploadRecordedResultBlobRefsForShare).not.toHaveBeenCalled();
    expect(uploadTraceBlobRefsForShare).not.toHaveBeenCalled();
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
    expect(makeRequest).toHaveBeenCalledWith(expect.stringContaining('teamId=team-456'), 'GET');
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
    expect(makeRequest).toHaveBeenCalledWith(expect.stringContaining('teamId=runtime-team'), 'GET');
    expect(makeRequest).not.toHaveBeenCalledWith(expect.stringContaining('teamId=team-456'), 'GET');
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
    expect(makeRequest).toHaveBeenCalledWith(expect.stringContaining('teamId=team-456'), 'GET');
    expect(makeRequest).not.toHaveBeenCalledWith(
      expect.stringContaining('teamId=unverified-team'),
      'GET',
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
    expect(makeRequest).toHaveBeenCalledWith(expect.not.stringContaining('teamId='), 'GET');
  });
});
