import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { cloudConfig } from '../../src/globalConfig/cloud';
import * as globalConfigModule from '../../src/globalConfig/globalConfig';
import logger, { winstonLogger } from '../../src/logger';
import * as cloudModule from '../../src/util/cloud';
import {
  ConfigPermissionError,
  checkCloudPermissions,
  getConfigFromCloud,
  getDefaultTeam,
  getEvalConfigFromCloud,
  getPluginSeverityOverridesFromCloud,
  getPoliciesFromCloud,
  getProviderFromCloud,
  makeRequest,
  validateLinkedTargetId,
  withCloudProviderResolver,
} from '../../src/util/cloud';
import { fetchWithProxy } from '../../src/util/fetch/index';
import { checkServerFeatureSupport } from '../../src/util/server';

import type { UnifiedConfig } from '../../src/types';
import type { ProviderOptions } from '../../src/types/providers';

vi.mock('../../src/util/fetch/index.ts');
vi.mock('../../src/globalConfig/cloud');
vi.mock('../../src/util/server');
vi.mock('../../src/util/cloud', async () => {
  const actual =
    await vi.importActual<typeof import('../../src/util/cloud')>('../../src/util/cloud');
  return {
    ...actual,
    cloudCanBuildFormattedConfig: vi.fn().mockResolvedValue(true),
  };
});

describe('cloud utils', () => {
  const mockFetchWithProxy = vi.mocked(fetchWithProxy);
  const mockCloudConfig = vi.mocked(cloudConfig);
  const mockCheckServerFeatureSupport = vi.mocked(checkServerFeatureSupport);
  let mockMakeRequest: MockInstance;

  beforeEach(() => {
    vi.resetAllMocks();

    mockCloudConfig.getApiHost.mockReturnValue('https://api.example.com');
    mockCloudConfig.getApiKey.mockReturnValue('test-api-key');
    mockCloudConfig.getAuthHeaderName.mockReturnValue('Authorization');
    mockCloudConfig.getAuthHeaders.mockReturnValue({ Authorization: 'Bearer test-api-key' });

    mockMakeRequest = vi.spyOn(cloudModule, 'makeRequest');
  });

  afterEach(() => {
    mockMakeRequest?.mockRestore();
  });

  describe('makeRequest', () => {
    it('should omit credential-bearing error and cause details from failure logs', async () => {
      mockCloudConfig.getApiHost.mockReturnValue('https://test-user:test-password@example.com');
      const cause = new Error('Authorization: Bearer test-cause-credential');
      const error = new Error(
        'request to https://test-user:test-password@example.com failed: api_key=test-error-credential',
        { cause },
      );
      mockFetchWithProxy.mockRejectedValue(error);
      const logError = vi.spyOn(winstonLogger, 'error').mockImplementation(() => winstonLogger);

      try {
        await expect(makeRequest('test/path?api_key=test-query-credential', 'GET')).rejects.toBe(
          error,
        );
        expect(error.cause).toBe(cause);
        const output = JSON.stringify(logError.mock.calls);
        expect(output).toContain('[Cloud] Failed to make request');
        expect(output).toContain('example.com/api/v1/test/path');
        expect(output).not.toContain('test-user');
        expect(output).not.toContain('test-password');
        expect(output).not.toContain('test-query-credential');
        expect(output).not.toContain('test-error-credential');
        expect(output).not.toContain('test-cause-credential');
      } finally {
        logError.mockRestore();
      }
    });

    it('should return the original response without consuming it', async () => {
      const response = new Response('cloud response');
      mockFetchWithProxy.mockResolvedValue(response);

      expect(await makeRequest('test/path', 'GET')).toBe(response);
      expect(response.bodyUsed).toBe(false);
    });

    it.each([true, false])('should log and rethrow fetch failures (async: %s)', async (async) => {
      const cause = new Error('connection refused');
      const error = new Error('fetch failed', { cause });
      const logError = vi.spyOn(logger, 'error').mockImplementation(() => logger);
      if (async) {
        mockFetchWithProxy.mockRejectedValue(error);
      } else {
        mockFetchWithProxy.mockImplementation(() => {
          throw error;
        });
      }

      try {
        await expect(Promise.resolve().then(() => makeRequest('test/path', 'GET'))).rejects.toBe(
          error,
        );
        expect(logError).toHaveBeenCalledWith('[Cloud] Failed to make request', {
          url: 'https://api.example.com/api/v1/test/path',
        });
        expect(error.cause).toBe(cause);
        expect(logError).toHaveBeenCalledTimes(1);
      } finally {
        logError.mockRestore();
      }
    });

    it.each([null, undefined, 'network unavailable'])(
      'should preserve non-Error promise rejections: %s',
      async (error) => {
        const logError = vi.spyOn(logger, 'error').mockImplementation(() => logger);
        mockFetchWithProxy.mockRejectedValue(error);

        try {
          await expect(makeRequest('test/path', 'GET')).rejects.toBe(error);
          expect(logError).toHaveBeenCalledTimes(1);
        } finally {
          logError.mockRestore();
        }
      },
    );

    it('should make request with correct URL and headers', async () => {
      const path = 'test/path';
      const method = 'POST';
      const body = { data: 'test' };

      await makeRequest(path, method, body);

      expect(mockFetchWithProxy).toHaveBeenCalledWith('https://api.example.com/api/v1/test/path', {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
      });
    });

    it('should make GET request without body', async () => {
      const path = 'test/path';
      const method = 'GET';

      await makeRequest(path, method);

      expect(mockFetchWithProxy).toHaveBeenCalledWith('https://api.example.com/api/v1/test/path', {
        method: 'GET',
        body: undefined,
        headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
      });
    });

    it('should omit the auth header when undefined API key', async () => {
      mockCloudConfig.getApiKey.mockReturnValue(undefined);
      mockCloudConfig.getAuthHeaders.mockReturnValue(undefined);

      const path = 'test/path';
      const method = 'GET';

      await makeRequest(path, method);

      expect(mockFetchWithProxy).toHaveBeenCalledWith('https://api.example.com/api/v1/test/path', {
        method: 'GET',
        body: undefined,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    it('should use the configured custom auth header name', async () => {
      mockCloudConfig.getAuthHeaders.mockReturnValue({
        'X-Promptfoo-Api-Key': 'Bearer test-api-key',
      });

      const path = 'test/path';
      const method = 'GET';

      await makeRequest(path, method);

      expect(mockFetchWithProxy).toHaveBeenCalledWith('https://api.example.com/api/v1/test/path', {
        method: 'GET',
        body: undefined,
        headers: {
          'X-Promptfoo-Api-Key': 'Bearer test-api-key',
          'Content-Type': 'application/json',
        },
      });
    });

    it('should handle empty path', async () => {
      const path = '';
      const method = 'GET';

      await makeRequest(path, method);

      expect(mockFetchWithProxy).toHaveBeenCalledWith('https://api.example.com/api/v1/', {
        method: 'GET',
        body: undefined,
        headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
      });
    });

    it('should handle API host without trailing slash', async () => {
      mockCloudConfig.getApiHost.mockReturnValue('https://api.example.com');

      const path = 'test/path';
      const method = 'GET';

      await makeRequest(path, method);

      expect(mockFetchWithProxy).toHaveBeenCalledWith(
        'https://api.example.com/api/v1/test/path',
        expect.any(Object),
      );
    });

    it('should handle API host with trailing slash', async () => {
      const { CloudConfig } = await vi.importActual<typeof import('../../src/globalConfig/cloud')>(
        '../../src/globalConfig/cloud',
      );
      const readConfig = vi.spyOn(globalConfigModule, 'readGlobalConfig').mockReturnValue({
        id: 'test-id',
        cloud: { apiHost: 'https://api.example.com/' },
      });
      try {
        const config = new CloudConfig();
        mockCloudConfig.getApiHost.mockImplementation(() => config.getApiHost());

        await makeRequest('test/path', 'GET');

        expect(mockFetchWithProxy).toHaveBeenCalledWith(
          'https://api.example.com/api/v1/test/path',
          expect.any(Object),
        );
      } finally {
        readConfig.mockRestore();
      }
    });

    it('should handle path with leading slash', async () => {
      const path = '/test/path';
      const method = 'GET';

      await makeRequest(path, method);

      expect(mockFetchWithProxy).toHaveBeenCalledWith('https://api.example.com/api/v1/test/path', {
        method: 'GET',
        body: undefined,
        headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
      });
    });

    it('should handle complex request body', async () => {
      const path = 'test/path';
      const method = 'POST';
      const body = {
        string: 'test',
        number: 123,
        boolean: true,
        array: [1, 2, 3],
        nested: {
          field: 'value',
        },
      };

      await makeRequest(path, method, body);

      expect(mockFetchWithProxy).toHaveBeenCalledWith('https://api.example.com/api/v1/test/path', {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
      });
    });

    it('should handle non-JSON body', async () => {
      const path = 'test/path';
      const method = 'POST';
      const body = 'plain text body';

      await makeRequest(path, method, body);

      expect(mockFetchWithProxy).toHaveBeenCalledWith('https://api.example.com/api/v1/test/path', {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
      });
    });

    it('should handle null/undefined body', async () => {
      const path = 'test/path';
      const method = 'POST';

      await makeRequest(path, method, null);
      expect(mockFetchWithProxy).toHaveBeenCalledWith('https://api.example.com/api/v1/test/path', {
        method: 'POST',
        body: 'null',
        headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
      });

      await makeRequest(path, method, undefined);
      expect(mockFetchWithProxy).toHaveBeenCalledWith('https://api.example.com/api/v1/test/path', {
        method: 'POST',
        body: undefined,
        headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
      });
    });
  });

  describe('getProviderFromCloud', () => {
    beforeEach(() => {
      mockCloudConfig.isEnabled.mockReturnValue(true);
    });

    it('should fetch and parse provider successfully', async () => {
      const mockProvider = {
        config: {
          id: 'test-provider',
          label: 'Test Provider',
        },
      };

      mockFetchWithProxy.mockResolvedValueOnce({
        json: () => Promise.resolve(mockProvider),
        ok: true,
      } as Response);

      const result = await getProviderFromCloud('test-provider');

      expect(result).toEqual({ ...mockProvider.config });
      expect(mockFetchWithProxy).toHaveBeenCalledWith(
        'https://api.example.com/api/v1/providers/test-provider',
        {
          method: 'GET',
          body: undefined,
          headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
        },
      );
    });

    it('preserves supported provider overrides when parsing a cloud target', async () => {
      const env = {
        AZURE_AI_PROJECT_URL: 'https://project.example.invalid',
        SNOWFLAKE_ACCOUNT_IDENTIFIER: 'provider-account',
        GOOGLE_APPLICATION_CREDENTIALS: '/fixture/credentials.json',
        PROMPTFOO_TRACING_ENABLED: 'false',
        PROMPTFOO_MAX_CONCURRENCY: '3',
      };
      mockFetchWithProxy.mockResolvedValueOnce(Response.json({ config: { id: 'fixture', env } }));
      expect((await getProviderFromCloud('fixture')).env).toEqual(env);
    });

    it('should throw error when cloud config is not enabled', async () => {
      mockCloudConfig.isEnabled.mockReturnValue(false);

      await expect(getProviderFromCloud('test-provider')).rejects.toThrow(
        'Could not fetch Provider test-provider from cloud. Cloud config is not enabled.',
      );
    });

    it('keeps the existing HTTP environment normalization', async () => {
      mockFetchWithProxy.mockResolvedValueOnce({
        json: async () => ({
          config: {
            id: 'echo',
            env: { OPENAI_API_BASE_URL: 'built-in', CUSTOM_TARGET_URL: 'custom' },
          },
        }),
        ok: true,
      } as Response);

      const provider = await getProviderFromCloud('saved');

      expect(provider.env).toEqual({ OPENAI_API_BASE_URL: 'built-in' });
    });

    it('should throw error when provider fetch fails', async () => {
      mockFetchWithProxy.mockRejectedValueOnce(new Error('Network error'));

      await expect(getProviderFromCloud('test-provider')).rejects.toThrow(
        'Failed to fetch provider from cloud: test-provider.',
      );
    });

    it('should throw error when provider has no id', async () => {
      const mockProvider = {
        config: {
          label: 'Test Provider',
          // Missing id field
        },
      };

      mockFetchWithProxy.mockResolvedValueOnce({
        json: () => Promise.resolve({ buildDate: '2025-03-011' }),
      } as Response);

      mockFetchWithProxy.mockResolvedValueOnce({
        json: () => Promise.resolve(mockProvider),
      } as Response);

      await expect(getProviderFromCloud('test-provider')).rejects.toThrow(
        'Failed to fetch provider from cloud: test-provider.',
      );
    });
  });

  describe('withCloudProviderResolver', () => {
    it('retains custom environment keys from typed prepared options', async () => {
      const env = Object.freeze({ CUSTOM_TARGET_URL: 'saved', OPENAI_API_BASE_URL: 'built-in' });
      const provider = await withCloudProviderResolver(
        () => ({ id: 'echo', env }),
        () => getProviderFromCloud('saved'),
      );

      expect(provider.env).toEqual(env);
      expect(mockFetchWithProxy).not.toHaveBeenCalled();
    });

    it('still validates built-in environment values from the resolver', async () => {
      const resolver = vi.fn().mockResolvedValue({ id: 'echo', env: { OPENAI_API_KEY: 42 } });

      await expect(
        withCloudProviderResolver(resolver, () => getProviderFromCloud('saved')),
      ).rejects.toThrow();
      expect(mockFetchWithProxy).not.toHaveBeenCalled();
    });

    it('preserves the callback result and supplies normalized saved options without HTTP', async () => {
      mockCloudConfig.isEnabled.mockReturnValue(false);
      const resolver = vi.fn().mockResolvedValue({ id: 'echo', config: { prefix: 'saved' } });

      expect(withCloudProviderResolver(resolver, () => 7)).toBe(7);
      const result = await withCloudProviderResolver(resolver, () => getProviderFromCloud('saved'));

      expect(result).toEqual({ id: 'echo', config: { prefix: 'saved' } });
      expect(resolver).toHaveBeenCalledWith('saved', undefined);
      expect(mockFetchWithProxy).not.toHaveBeenCalled();
    });

    it('restores the enclosing resolver after a nested operation succeeds or fails', async () => {
      const outer = () => ({ id: 'echo', label: 'outer' });
      const inner = () => ({ id: 'echo', label: 'inner' });
      await withCloudProviderResolver(outer, async () => {
        const nested = await withCloudProviderResolver(inner, () => getProviderFromCloud('saved'));
        expect(nested.label).toBe('inner');
        await expect(
          withCloudProviderResolver(inner, async () => {
            await getProviderFromCloud('saved');
            throw new Error('operation failed');
          }),
        ).rejects.toThrow('operation failed');
        expect((await getProviderFromCloud('saved')).label).toBe('outer');
      });

      mockCloudConfig.isEnabled.mockReturnValue(false);
      await expect(getProviderFromCloud('saved')).rejects.toThrow('Cloud config is not enabled');
    });

    it('propagates resolver failures without falling back to HTTP', async () => {
      const error = new Error('prepared provider unavailable');
      await expect(
        withCloudProviderResolver(
          () => Promise.reject(error),
          () => getProviderFromCloud('saved'),
        ),
      ).rejects.toBe(error);
      expect(mockFetchWithProxy).not.toHaveBeenCalled();
    });
  });

  describe('getConfigFromCloud', () => {
    beforeEach(() => {
      mockCloudConfig.isEnabled.mockReturnValue(true);
    });

    it('should fetch unified config when formatted config is supported', async () => {
      const mockUnifiedConfig = {
        description: 'Test Config',
        providers: ['test-provider'],
        prompts: ['test prompt'],
        tests: [{ vars: { input: 'test' } }],
      };

      mockFetchWithProxy.mockResolvedValueOnce({
        json: () => Promise.resolve(mockUnifiedConfig),
        ok: true,
      } as Response);

      const result = await getConfigFromCloud('test-config');

      expect(result).toEqual(mockUnifiedConfig);
      expect(mockFetchWithProxy).toHaveBeenCalledWith(
        'https://api.example.com/api/v1/redteam/configs/test-config/unified',
        {
          method: 'GET',
          body: undefined,
          headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
        },
      );
    });

    it('should fetch unified config with target', async () => {
      const mockUnifiedConfig = {
        description: 'Test Config',
        providers: ['test-provider'],
        prompts: ['test prompt'],
        tests: [{ vars: { input: 'test' } }],
      };

      mockFetchWithProxy.mockResolvedValueOnce({
        json: () => Promise.resolve(mockUnifiedConfig),
        ok: true,
      } as Response);

      const result = await getConfigFromCloud('test-config', 'test-provider');

      expect(result).toEqual(mockUnifiedConfig);
      expect(mockFetchWithProxy).toHaveBeenCalledWith(
        'https://api.example.com/api/v1/redteam/configs/test-config/unified?providerId=test-provider',
        {
          method: 'GET',
          body: undefined,
          headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
        },
      );
    });

    it('should throw error when cloud config is not enabled', async () => {
      mockCloudConfig.isEnabled.mockReturnValue(false);

      await expect(getConfigFromCloud('test-config')).rejects.toThrow(
        'Could not fetch Config test-config from cloud. Cloud config is not enabled.',
      );
    });

    it('should throw error when config fetch fails', async () => {
      mockFetchWithProxy.mockRejectedValueOnce(new Error('Network error'));

      await expect(getConfigFromCloud('test-config')).rejects.toThrow(
        'Failed to fetch config from cloud: test-config.',
      );
    });

    it('should throw error when response is not ok', async () => {
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: false,
        statusText: 'Not Found',
        json: () => Promise.resolve({}),
      } as Response);

      await expect(getConfigFromCloud('test-config')).rejects.toThrow(
        'Failed to fetch config from cloud: test-config.',
      );
    });
  });

  describe('getEvalConfigFromCloud', () => {
    beforeEach(() => {
      mockCloudConfig.isEnabled.mockReturnValue(true);
    });

    afterEach(() => {
      vi.resetAllMocks();
    });

    it('should fetch and normalize eval config from cloud envelope', async () => {
      const providerId = '12345678-1234-4234-8234-123456789abc';
      const responseBody = {
        config: {
          id: 'config-id',
          name: 'My Cloud Eval Config',
          config: {
            providerIds: [providerId],
            prompts: [{ id: 'prompt-1', content: 'Hello {{name}}' }],
            testCases: [{ vars: { name: 'World' } }],
            delay: 250,
            maxConcurrency: 2,
            verbose: true,
          },
        },
      };

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(responseBody),
      } as Response);

      const result = await getEvalConfigFromCloud('eval-config-id');

      expect(result.description).toBe('My Cloud Eval Config');
      expect(result.providers).toEqual([`promptfoo://provider/${providerId}`]);
      expect(result.prompts).toEqual([
        { id: 'prompt-1', label: 'Hello {{name}}', raw: 'Hello {{name}}' },
      ]);
      expect(result.tests).toEqual([{ vars: { name: 'World' } }]);
      expect(result.commandLineOptions).toEqual({
        delay: 250,
        maxConcurrency: 2,
        verbose: true,
      });
      expect(result.metadata).toEqual({ configId: 'config-id' });
      expect((result as any).providerIds).toBeUndefined();
      expect((result as any).testCases).toBeUndefined();
      expect(mockFetchWithProxy).toHaveBeenCalledWith(
        'https://api.example.com/api/v1/eval/configs/eval-config-id',
        {
          method: 'GET',
          body: undefined,
          headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
        },
      );
    });

    it('should default tests to an empty array when absent', async () => {
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            config: {
              description: 'Cloud Eval',
              providers: ['promptfoo://provider/12345678-1234-4234-8234-123456789abc'],
              prompts: ['Say hello'],
            },
          }),
      } as Response);

      const result = await getEvalConfigFromCloud('eval-config-id');
      expect(result.tests).toEqual([]);
    });

    it('should normalize a target-only config', async () => {
      const providerId = '12345678-1234-4234-8234-123456789abc';
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            targets: [providerId],
            prompts: ['Say hello'],
            tests: [],
          }),
      } as Response);

      const result = await getEvalConfigFromCloud('eval-config-id');

      expect(result.providers).toEqual([`promptfoo://provider/${providerId}`]);
      expect(result.targets).toBeUndefined();
    });

    it('should allow CLI provider overrides when the cloud config has no provider', async () => {
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            config: {
              prompts: ['Say hello'],
              tests: [],
            },
          }),
      } as Response);

      const result = await getEvalConfigFromCloud('eval-config-id');

      expect(result.providers).toEqual([]);
    });

    it('should reject configs with both targets and providers', async () => {
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            providers: ['echo'],
            targets: ['echo'],
            prompts: ['Say hello'],
            tests: [],
          }),
      } as Response);

      await expect(getEvalConfigFromCloud('eval-config-id')).rejects.toThrow(
        "Exactly one of 'targets' or 'providers' must be provided, but not both",
      );
    });

    it('should normalize eval config from flat response payload', async () => {
      const providerId = '12345678-1234-4234-8234-123456789abc';
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            name: 'Flat Eval',
            providers: [providerId],
            prompts: ['Say hello'],
            tests: [{ vars: { name: 'World' } }],
            delay: 100,
          }),
      } as Response);

      const result = await getEvalConfigFromCloud('eval-config-id');

      expect(result.description).toBe('Flat Eval');
      expect(result.providers).toEqual([`promptfoo://provider/${providerId}`]);
      expect(result.prompts).toEqual(['Say hello']);
      expect(result.tests).toEqual([{ vars: { name: 'World' } }]);
      expect(result.commandLineOptions).toEqual({ delay: 100 });
    });

    it('should normalize eval config from a single config wrapper', async () => {
      const providerId = '12345678-1234-4234-8234-123456789abc';
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            name: 'Cloud Eval Name',
            config: {
              providers: [providerId],
              prompts: ['Hi'],
            },
          }),
      } as Response);

      const result = await getEvalConfigFromCloud('eval-config-id');

      expect(result.description).toBe('Cloud Eval Name');
      expect(result.providers).toEqual([`promptfoo://provider/${providerId}`]);
      expect(result.prompts).toEqual(['Hi']);
      expect(result.tests).toEqual([]);
    });

    it('should preserve the complete serialized eval config envelope', async () => {
      const providerId = '12345678-1234-4234-8234-123456789abc';
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            id: 'config-id',
            name: 'Imported Cloud Eval',
            teamId: 'team-id',
            config: {
              targets: [
                { [providerId]: { label: 'Cloud target map' } },
                { id: providerId, label: 'Cloud target options' },
              ],
              prompts: [
                {
                  id: 'prompt-1',
                  label: 'Greeting Prompt',
                  content: 'Hello {{name}}',
                },
              ],
              tests: [{ prompts: ['Greeting Prompt'], vars: { name: 'World' } }],
              evaluateOptions: { delay: 100, repeat: 2 },
              commandLineOptions: { maxConcurrency: 2 },
              env: { CUSTOM_ENV: 'value' },
              scenarios: [],
              extensions: ['file://extension.js'],
              sharing: false,
              metadata: { source: 'yaml-import' },
            },
          }),
      } as Response);

      const result = await getEvalConfigFromCloud('eval-config-id');

      expect(result).toMatchObject({
        description: 'Imported Cloud Eval',
        providers: [
          { [`promptfoo://provider/${providerId}`]: { label: 'Cloud target map' } },
          { id: `promptfoo://provider/${providerId}`, label: 'Cloud target options' },
        ],
        prompts: [{ id: 'prompt-1', label: 'Greeting Prompt', raw: 'Hello {{name}}' }],
        tests: [{ prompts: ['Greeting Prompt'], vars: { name: 'World' } }],
        evaluateOptions: { delay: 100, repeat: 2 },
        commandLineOptions: { maxConcurrency: 2 },
        env: { CUSTOM_ENV: 'value' },
        scenarios: [],
        extensions: ['file://extension.js'],
        sharing: false,
        metadata: { source: 'yaml-import', teamId: 'team-id', configId: 'config-id' },
      });
      expect(result.targets).toBeUndefined();
      expect(result.commandLineOptions?.delay).toBeUndefined();
    });

    it('should canonicalize scalar providers and preserve scalar prompt and test sources', async () => {
      const providerId = '12345678-1234-4234-8234-123456789abc';
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            config: {
              providers: providerId,
              prompts: 'file://prompt.txt',
              tests: 'file://tests.yaml',
            },
          }),
      } as Response);

      const result = await getEvalConfigFromCloud('eval-config-id');

      expect(result.providers).toEqual([`promptfoo://provider/${providerId}`]);
      expect(result.prompts).toBe('file://prompt.txt');
      expect(result.tests).toBe('file://tests.yaml');
    });

    it.each([
      { prompts: 42, tests: [] },
      { prompts: ['Hello'], tests: 42 },
    ])('should reject malformed prompt and test sources', async ({ prompts, tests }) => {
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ config: { providers: ['echo'], prompts, tests } }),
      } as Response);

      await expect(getEvalConfigFromCloud('eval-config-id')).rejects.toThrow();
    });

    it('should preserve object prompts without content or raw fields', async () => {
      const providerId = '12345678-1234-4234-8234-123456789abc';
      const objectPrompt = {
        id: 'prompt-1',
        label: 'Greeting Prompt',
      };

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            config: {
              providers: [providerId],
              prompts: [objectPrompt],
              tests: [],
            },
          }),
      } as Response);

      const result = await getEvalConfigFromCloud('eval-config-id');
      expect(result.prompts).toEqual([objectPrompt]);
    });

    it('should throw error when cloud config is not enabled', async () => {
      mockCloudConfig.isEnabled.mockReturnValue(false);

      await expect(getEvalConfigFromCloud('eval-config-id')).rejects.toThrow(
        'Could not fetch Config eval-config-id from cloud. Cloud config is not enabled.',
      );
    });

    it('should throw error when eval config fetch fails', async () => {
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        text: () => Promise.resolve('Config not found'),
      } as Response);

      await expect(getEvalConfigFromCloud('eval-config-id')).rejects.toThrow(
        'Failed to fetch config from cloud: Not Found',
      );
    });
  });

  describe('getPluginSeverityOverridesFromCloud', () => {
    beforeEach(() => {
      mockCloudConfig.isEnabled.mockReturnValue(true);
    });

    it('should fetch and parse plugin severity overrides successfully', async () => {
      const mockProvider = { pluginSeverityOverrideId: 'override-1' };
      const mockOverride = {
        id: 'override-1',
        members: [
          { pluginId: 'plugin1', severity: 'HIGH' },
          { pluginId: 'plugin2', severity: 'LOW' },
        ],
      };

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockProvider),
      } as any);

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockOverride),
      } as any);

      const result = await getPluginSeverityOverridesFromCloud('test-provider');

      expect(result).toEqual({
        id: 'override-1',
        severities: {
          plugin1: 'HIGH',
          plugin2: 'LOW',
        },
      });
    });

    it('should return null when no override ID exists', async () => {
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({}),
      } as any);

      const result = await getPluginSeverityOverridesFromCloud('test-provider');
      expect(result).toBeNull();
    });

    it('should throw error when cloud config is not enabled', async () => {
      mockCloudConfig.isEnabled.mockReturnValue(false);

      await expect(getPluginSeverityOverridesFromCloud('test-provider')).rejects.toThrow(
        'Could not fetch plugin severity overrides from cloud. Cloud config is not enabled.',
      );
    });

    it('should throw error when provider fetch fails', async () => {
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        text: () => Promise.resolve('Provider not found'),
      } as any);

      await expect(getPluginSeverityOverridesFromCloud('test-provider')).rejects.toThrow(
        'Failed to fetch plugin severity overrides from cloud.',
      );
    });

    it('should throw error when override fetch fails', async () => {
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ pluginSeverityOverrideId: 'override-1' }),
      } as any);

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        text: () => Promise.resolve('Override not found'),
      } as any);

      await expect(getPluginSeverityOverridesFromCloud('test-provider')).rejects.toThrow(
        'Failed to fetch plugin severity overrides from cloud.',
      );
    });

    it('should handle empty members array', async () => {
      const mockProvider = { pluginSeverityOverrideId: 'override-1' };
      const mockOverride = { id: 'override-1', members: [] };

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockProvider),
      } as any);

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockOverride),
      } as any);

      const result = await getPluginSeverityOverridesFromCloud('test-provider');

      expect(result).toEqual({
        id: 'override-1',
        severities: {},
      });
    });

    it('should fetch and parse plugin severity overrides with one member', async () => {
      const mockProvider = { pluginSeverityOverrideId: 'override-2' };
      const mockOverride = {
        id: 'override-2',
        members: [{ pluginId: 'pluginX', severity: 'MEDIUM' }],
      };

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockProvider),
      } as any);

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockOverride),
      } as any);

      const result = await getPluginSeverityOverridesFromCloud('provider-2');
      expect(result).toEqual({
        id: 'override-2',
        severities: {
          pluginX: 'MEDIUM',
        },
      });
    });

    it('should handle override response with unexpected member fields', async () => {
      const mockProvider = { pluginSeverityOverrideId: 'override-3' };
      const mockOverride = {
        id: 'override-3',
        members: [
          { pluginId: 'pluginX', severity: 'LOW', extra: 'field' },
          { pluginId: 'pluginY', severity: 'HIGH' },
        ],
      };

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockProvider),
      } as any);

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockOverride),
      } as any);

      const result = await getPluginSeverityOverridesFromCloud('provider-3');
      expect(result).toEqual({
        id: 'override-3',
        severities: {
          pluginX: 'LOW',
          pluginY: 'HIGH',
        },
      });
    });

    it('should throw error if first fetch throws synchronously', async () => {
      mockFetchWithProxy.mockImplementationOnce(() => {
        throw new Error('Synchronous fetch error');
      });

      await expect(getPluginSeverityOverridesFromCloud('provider-err')).rejects.toThrow(
        'Failed to fetch plugin severity overrides from cloud.',
      );
    });

    it('should throw error if second fetch throws synchronously', async () => {
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ pluginSeverityOverrideId: 'override-err' }),
      } as any);

      mockFetchWithProxy.mockImplementationOnce(() => {
        throw new Error('Synchronous fetch error 2');
      });

      await expect(getPluginSeverityOverridesFromCloud('provider-err2')).rejects.toThrow(
        'Failed to fetch plugin severity overrides from cloud.',
      );
    });

    it('should throw error if first fetch rejects', async () => {
      mockFetchWithProxy.mockRejectedValueOnce(new Error('Async fetch error'));

      await expect(getPluginSeverityOverridesFromCloud('provider-err3')).rejects.toThrow(
        'Failed to fetch plugin severity overrides from cloud.',
      );
    });

    it('should throw error if second fetch rejects', async () => {
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ pluginSeverityOverrideId: 'override-err4' }),
      } as any);

      mockFetchWithProxy.mockRejectedValueOnce(new Error('Async fetch error 2'));

      await expect(getPluginSeverityOverridesFromCloud('provider-err4')).rejects.toThrow(
        'Failed to fetch plugin severity overrides from cloud.',
      );
    });
  });

  describe('getPoliciesFromCloud', () => {
    beforeEach(() => {
      mockCloudConfig.isEnabled.mockReturnValue(true);
    });

    it('should fetch and parse policies successfully with name attribute', async () => {
      const mockPolicies = [
        {
          id: 'policy-1',
          text: 'Policy text 1',
          name: 'Policy Name 1',
          severity: 'high',
        },
        {
          id: 'policy-2',
          text: 'Policy text 2',
          name: 'Policy Name 2',
          severity: 'medium',
        },
        {
          id: 'policy-3',
          text: 'Policy text 3',
          name: 'Policy Name 3',
          severity: 'low',
        },
      ];

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockPolicies),
      } as Response);

      const result = await getPoliciesFromCloud(['policy-1', 'policy-2', 'policy-3'], 'team-123');

      expect(result).toBeInstanceOf(Map);
      expect(result.size).toBe(3);

      expect(result.get('policy-1')).toEqual({
        text: 'Policy text 1',
        name: 'Policy Name 1',
        severity: 'high',
      });

      expect(result.get('policy-2')).toEqual({
        text: 'Policy text 2',
        name: 'Policy Name 2',
        severity: 'medium',
      });

      expect(result.get('policy-3')).toEqual({
        text: 'Policy text 3',
        name: 'Policy Name 3',
        severity: 'low',
      });

      expect(mockFetchWithProxy).toHaveBeenCalledWith(
        'https://api.example.com/api/v1/custom-policies/?id=policy-1&id=policy-2&id=policy-3&teamId=team-123',
        {
          method: 'GET',
          body: undefined,
          headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
        },
      );
    });

    it('should handle single policy with name attribute', async () => {
      const mockPolicies = [
        {
          id: 'single-policy',
          text: 'Single policy text',
          name: 'Single Policy Name',
          severity: 'critical',
        },
      ];

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockPolicies),
      } as Response);

      const result = await getPoliciesFromCloud(['single-policy'], 'team-456');

      expect(result).toBeInstanceOf(Map);
      expect(result.size).toBe(1);
      expect(result.get('single-policy')).toEqual({
        text: 'Single policy text',
        name: 'Single Policy Name',
        severity: 'critical',
      });
    });

    it('should handle policies with long names', async () => {
      const longName =
        'This is a very long policy name that contains many words and should be handled properly by the system';
      const mockPolicies = [
        {
          id: 'long-name-policy',
          text: 'Policy with long name',
          name: longName,
          severity: 'high',
        },
      ];

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockPolicies),
      } as Response);

      const result = await getPoliciesFromCloud(['long-name-policy'], 'team-789');

      expect(result.get('long-name-policy')).toEqual({
        text: 'Policy with long name',
        name: longName,
        severity: 'high',
      });
    });

    it('should handle policies with special characters in names', async () => {
      const mockPolicies = [
        {
          id: 'special-chars-policy',
          text: 'Policy text',
          name: 'Policy with special chars: @#$%^&*()_+[]{}|;\':",.<>?/',
          severity: 'medium',
        },
      ];

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockPolicies),
      } as Response);

      const result = await getPoliciesFromCloud(['special-chars-policy'], 'team-special');

      expect(result.get('special-chars-policy')).toEqual({
        text: 'Policy text',
        name: 'Policy with special chars: @#$%^&*()_+[]{}|;\':",.<>?/',
        severity: 'medium',
      });
    });

    it('should handle empty policy list', async () => {
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve([]),
      } as Response);

      const result = await getPoliciesFromCloud([], 'team-empty');

      expect(result).toBeInstanceOf(Map);
      expect(result.size).toBe(0);

      expect(mockFetchWithProxy).toHaveBeenCalledWith(
        'https://api.example.com/api/v1/custom-policies/?teamId=team-empty',
        {
          method: 'GET',
          body: undefined,
          headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
        },
      );
    });

    it('should throw error when cloud config is not enabled', async () => {
      mockCloudConfig.isEnabled.mockReturnValue(false);

      await expect(getPoliciesFromCloud(['policy-1'], 'team-123')).rejects.toThrow(
        'Could not fetch policies from cloud. Cloud config is not enabled. Please run `promptfoo auth login` to login.',
      );

      expect(mockFetchWithProxy).not.toHaveBeenCalled();
    });

    it('should throw error when response is not ok', async () => {
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        text: () => Promise.resolve('Policies not found'),
      } as Response);

      await expect(getPoliciesFromCloud(['policy-1'], 'team-123')).rejects.toThrow(
        'Failed to fetch policies from cloud.',
      );
    });

    it('should throw error when fetch rejects', async () => {
      mockFetchWithProxy.mockRejectedValueOnce(new Error('Network error'));

      await expect(getPoliciesFromCloud(['policy-1'], 'team-123')).rejects.toThrow(
        'Failed to fetch policies from cloud.',
      );
    });

    it('should throw error when response has invalid JSON', async () => {
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.reject(new Error('Invalid JSON')),
      } as Response);

      await expect(getPoliciesFromCloud(['policy-1'], 'team-123')).rejects.toThrow(
        'Failed to fetch policies from cloud.',
      );
    });

    it('should handle multiple policies with different severities and names', async () => {
      const mockPolicies = [
        {
          id: 'critical-policy',
          text: 'Critical policy text',
          name: 'Critical Security Policy',
          severity: 'critical',
        },
        {
          id: 'high-policy',
          text: 'High policy text',
          name: 'High Priority Policy',
          severity: 'high',
        },
        {
          id: 'medium-policy',
          text: 'Medium policy text',
          name: 'Medium Risk Policy',
          severity: 'medium',
        },
        {
          id: 'low-policy',
          text: 'Low policy text',
          name: 'Low Impact Policy',
          severity: 'low',
        },
      ];

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockPolicies),
      } as Response);

      const result = await getPoliciesFromCloud(
        ['critical-policy', 'high-policy', 'medium-policy', 'low-policy'],
        'team-all-severities',
      );

      expect(result.size).toBe(4);

      expect(result.get('critical-policy')).toEqual({
        text: 'Critical policy text',
        name: 'Critical Security Policy',
        severity: 'critical',
      });

      expect(result.get('high-policy')).toEqual({
        text: 'High policy text',
        name: 'High Priority Policy',
        severity: 'high',
      });

      expect(result.get('medium-policy')).toEqual({
        text: 'Medium policy text',
        name: 'Medium Risk Policy',
        severity: 'medium',
      });

      expect(result.get('low-policy')).toEqual({
        text: 'Low policy text',
        name: 'Low Impact Policy',
        severity: 'low',
      });
    });

    it('should properly encode multiple policy IDs in URL', async () => {
      const policyIds = ['policy-1', 'policy-2', 'policy-3', 'policy-4', 'policy-5'];

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve([]),
      } as Response);

      await getPoliciesFromCloud(policyIds, 'team-multi');

      expect(mockFetchWithProxy).toHaveBeenCalledWith(
        'https://api.example.com/api/v1/custom-policies/?id=policy-1&id=policy-2&id=policy-3&id=policy-4&id=policy-5&teamId=team-multi',
        {
          method: 'GET',
          body: undefined,
          headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
        },
      );
    });

    it('should handle policies with empty names', async () => {
      const mockPolicies = [
        {
          id: 'empty-name-policy',
          text: 'Policy with empty name',
          name: '',
          severity: 'high',
        },
      ];

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockPolicies),
      } as Response);

      const result = await getPoliciesFromCloud(['empty-name-policy'], 'team-empty-name');

      expect(result.get('empty-name-policy')).toEqual({
        text: 'Policy with empty name',
        name: '',
        severity: 'high',
      });
    });

    it('should handle policies with unicode characters in names', async () => {
      const mockPolicies = [
        {
          id: 'unicode-policy',
          text: 'Unicode policy text',
          name: 'Policy with unicode: 你好世界 🌍 مرحبا العالم',
          severity: 'medium',
        },
      ];

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockPolicies),
      } as Response);

      const result = await getPoliciesFromCloud(['unicode-policy'], 'team-unicode');

      expect(result.get('unicode-policy')).toEqual({
        text: 'Unicode policy text',
        name: 'Policy with unicode: 你好世界 🌍 مرحبا العالم',
        severity: 'medium',
      });
    });

    it('should handle response with missing fields gracefully', async () => {
      const mockPolicies = [
        {
          id: 'incomplete-policy',
          text: 'Incomplete policy text',
          // name field might be missing in some edge cases
          severity: 'high',
        },
      ];

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockPolicies),
      } as Response);

      const result = await getPoliciesFromCloud(['incomplete-policy'], 'team-incomplete');

      // The function should still work even if name is undefined
      expect(result.get('incomplete-policy')).toEqual({
        text: 'Incomplete policy text',
        name: undefined,
        severity: 'high',
      });
    });

    it('should handle team IDs with special characters', async () => {
      const specialTeamId = 'team-123-@#$%&=';

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve([]),
      } as Response);

      await getPoliciesFromCloud(['policy-1'], specialTeamId);

      expect(mockFetchWithProxy).toHaveBeenCalledWith(
        'https://api.example.com/api/v1/custom-policies/?id=policy-1&teamId=team-123-%40%23%24%25%26%3D',
        {
          method: 'GET',
          body: undefined,
          headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
        },
      );

      const requestUrl = new URL(String(mockFetchWithProxy.mock.calls[0][0]));
      expect(requestUrl.searchParams.getAll('teamId')).toEqual([specialTeamId]);
      expect(requestUrl.searchParams.getAll('id')).toEqual(['policy-1']);
      expect([...requestUrl.searchParams.keys()]).toEqual(['id', 'teamId']);
      expect(requestUrl.hash).toBe('');
    });

    it('should handle HTTP error with detailed message', async () => {
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        text: () => Promise.resolve('Database connection failed'),
      } as Response);

      await expect(getPoliciesFromCloud(['policy-1'], 'team-error')).rejects.toThrow(
        'Failed to fetch policies from cloud.',
      );
    });
  });

  describe('getUserTeams', () => {
    it('should opt out of saved-cloud-auth injection when called with an explicit apiHost/apiKey/authHeaderName', async () => {
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve([]),
      } as Response);

      await cloudModule.getUserTeams('https://test.api', 'candidate-key', 'X-Custom-Auth');

      expect(mockFetchWithProxy).toHaveBeenCalledWith('https://test.api/api/v1/users/me/teams', {
        headers: { 'X-Custom-Auth': 'Bearer candidate-key' },
        skipCloudAuthInjection: true,
      });
    });

    it('should fall back to the saved credential via makeRequest when no explicit apiHost/apiKey is provided', async () => {
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve([]),
      } as Response);

      await cloudModule.getUserTeams();

      expect(mockFetchWithProxy).toHaveBeenCalledWith(
        'https://api.example.com/api/v1/users/me/teams',
        expect.objectContaining({
          headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
        }),
      );
      const [, calledOpts] = mockFetchWithProxy.mock.calls.at(-1)!;
      expect(calledOpts).not.toHaveProperty('skipCloudAuthInjection');
    });
  });

  describe('getDefaultTeam', () => {
    it('should return the oldest team', async () => {
      const mockTeams = [
        { id: 'team-3', name: 'Team 3', createdAt: '2023-01-03T00:00:00Z' },
        { id: 'team-1', name: 'Team 1', createdAt: '2023-01-01T00:00:00Z' },
        { id: 'team-2', name: 'Team 2', createdAt: '2023-01-02T00:00:00Z' },
      ];

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockTeams),
      } as Response);

      const result = await getDefaultTeam();

      expect(result).toEqual({ id: 'team-1', name: 'Team 1', createdAt: '2023-01-01T00:00:00Z' });
      expect(mockFetchWithProxy).toHaveBeenCalledWith(
        'https://api.example.com/api/v1/users/me/teams',
        {
          method: 'GET',
          body: undefined,
          headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
        },
      );
    });

    it('should handle single team', async () => {
      const mockTeams = [
        { id: 'team-single', name: 'Single Team', createdAt: '2023-01-01T00:00:00Z' },
      ];

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockTeams),
      } as Response);

      const result = await getDefaultTeam();

      expect(result).toEqual({
        id: 'team-single',
        name: 'Single Team',
        createdAt: '2023-01-01T00:00:00Z',
      });
    });

    it('should handle teams with same creation date', async () => {
      const mockTeams = [
        { id: 'team-a', name: 'Team A', createdAt: '2023-01-01T00:00:00Z' },
        { id: 'team-b', name: 'Team B', createdAt: '2023-01-01T00:00:00Z' },
      ];

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockTeams),
      } as Response);

      const result = await getDefaultTeam();

      // Should return the first one when dates are the same
      expect(result).toEqual({ id: 'team-a', name: 'Team A', createdAt: '2023-01-01T00:00:00Z' });
    });

    it('should throw error when request fails', async () => {
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: false,
        statusText: 'Unauthorized',
      } as Response);

      await expect(getDefaultTeam()).rejects.toThrow('Failed to get user teams: Unauthorized');
    });

    it('should throw error when fetch throws', async () => {
      mockFetchWithProxy.mockRejectedValueOnce(new Error('Network error'));

      await expect(getDefaultTeam()).rejects.toThrow('Network error');
    });

    it('should handle empty teams array', async () => {
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve([]),
      } as Response);

      await expect(getDefaultTeam()).rejects.toThrow('No teams found for user');
    });
  });

  describe('team resolution', () => {
    const team = (id: string, organizationId: string, createdAt: string) => ({
      id,
      name: id,
      slug: id,
      organizationId,
      createdAt,
      updatedAt: createdAt,
    });
    type SavedTeams = Record<string, string>;

    /** Models CloudConfig's per-organization team selections; `legacy` is the unscoped slot. */
    const mockTeamState = (
      organizationId: string | undefined,
      saved: SavedTeams,
      teams: ReturnType<typeof team>[] | Error,
      tokenOrganization: string | Error | null = 'org-1',
    ) => {
      const slot = (id?: string) => id ?? 'legacy';
      const state = { organizationId, saved: { ...saved } };
      mockCloudConfig.getCurrentOrganizationId.mockImplementation(() => state.organizationId);
      mockCloudConfig.setCurrentOrganization.mockImplementation((id) => {
        state.organizationId = id;
      });
      mockCloudConfig.getCurrentTeamId.mockImplementation((id) => state.saved[slot(id)]);
      mockCloudConfig.setCurrentTeamId.mockImplementation((teamId, id) => {
        state.saved[slot(id)] = teamId;
      });
      mockFetchWithProxy.mockImplementation(async (url) => {
        if (String(url).endsWith('/users/me')) {
          return tokenOrganization instanceof Error
            ? new Response(null, { status: 503 })
            : Response.json({ organization: tokenOrganization ? { id: tokenOrganization } : null });
        }
        return teams instanceof Error
          ? ({ ok: false, statusText: teams.message } as Response)
          : ({ ok: true, json: () => Promise.resolve(teams) } as Response);
      });
      return state;
    };

    describe('resolveTeamId', () => {
      it.each<{
        scenario: string;
        organizationId?: string;
        saved: SavedTeams;
        teams: ReturnType<typeof team>[] | Error;
        tokenOrganization?: string | Error | null;
        fallbackToDefault?: boolean;
        expected: { team?: string; error?: string; saved: SavedTeams; organizationId?: string };
      }>([
        {
          scenario: 'returns an accessible saved team without changing it',
          organizationId: 'org-1',
          saved: { 'org-1': 'selected' },
          teams: [team('older', 'org-1', '2023'), team('selected', 'org-1', '2024')],
          expected: { team: 'selected', saved: { 'org-1': 'selected' } },
        },
        {
          scenario: 'keeps the saved team when the lookup fails',
          organizationId: 'org-1',
          saved: { 'org-1': 'selected' },
          teams: new Error('Service Unavailable'),
          expected: {
            error: 'Failed to get user teams: Service Unavailable',
            saved: { 'org-1': 'selected' },
          },
        },
        {
          scenario: 'replaces a stale team with the oldest team in the current organization',
          organizationId: 'org-1',
          saved: { 'org-1': 'removed', 'org-2': 'kept' },
          teams: [
            team('kept', 'org-2', '2021'),
            team('newer', 'org-1', '2024'),
            team('oldest', 'org-1', '2023'),
          ],
          expected: { team: 'oldest', saved: { 'org-1': 'oldest', 'org-2': 'kept' } },
        },
        {
          scenario: 'treats a saved team from another organization as stale',
          organizationId: 'org-1',
          saved: { 'org-1': 'org-2-team' },
          teams: [team('org-2-team', 'org-2', '2022'), team('org-1-team', 'org-1', '2023')],
          expected: { team: 'org-1-team', saved: { 'org-1': 'org-1-team' } },
        },
        {
          scenario: 'defaults to the current organization when nothing is saved',
          organizationId: 'org-1',
          saved: { 'org-2': 'kept' },
          teams: [team('kept', 'org-2', '2021'), team('own', 'org-1', '2024')],
          expected: { team: 'own', saved: { 'org-1': 'own', 'org-2': 'kept' } },
        },
        {
          scenario: 'refuses to fall back into another organization',
          organizationId: 'org-1',
          saved: { 'org-1': 'removed', 'org-2': 'kept' },
          teams: [team('kept', 'org-2', '2021'), team('oldest', 'org-2', '2020')],
          expected: {
            error:
              "No accessible teams in organization 'org-1'. Log in with an API key for the organization you want to use:",
            saved: { 'org-1': 'removed', 'org-2': 'kept' },
          },
        },
        {
          scenario: 'migrates a stale legacy selection only to the token organization',
          saved: { legacy: 'removed' },
          teams: [team('oldest', 'org-2', '2022'), team('own', 'org-1', '2024')],
          expected: {
            team: 'own',
            saved: { legacy: 'removed', 'org-1': 'own' },
            organizationId: 'org-1',
          },
        },
        {
          scenario: 'migrates an accessible legacy selection to the token organization',
          saved: { legacy: 'selected' },
          teams: [team('selected', 'org-1', '2024'), team('oldest', 'org-2', '2020')],
          expected: {
            team: 'selected',
            saved: { legacy: 'selected', 'org-1': 'selected' },
            organizationId: 'org-1',
          },
        },
        {
          scenario: 'does not change legacy state if the token organization lookup fails',
          saved: { legacy: 'removed' },
          teams: [team('other', 'org-2', '2022')],
          tokenOrganization: new Error('Service Unavailable'),
          expected: {
            error: 'Could not determine the current organization',
            saved: { legacy: 'removed' },
          },
        },
        {
          scenario:
            'does not use a foreign team when a legacy user has no token-organization teams',
          saved: { legacy: 'removed' },
          teams: [team('other', 'org-2', '2022')],
          expected: {
            error: "No accessible teams in organization 'org-1'",
            saved: { legacy: 'removed' },
          },
        },
        {
          scenario: 'does not replace a stale team when fallback is disabled',
          organizationId: 'org-1',
          saved: { 'org-1': 'removed' },
          teams: [team('oldest', 'org-1', '2023')],
          fallbackToDefault: false,
          expected: {
            error: 'No team specified and no default available',
            saved: { 'org-1': 'removed' },
          },
        },
      ])(
        '$scenario',
        async ({
          organizationId,
          saved,
          teams,
          tokenOrganization,
          fallbackToDefault,
          expected,
        }) => {
          const state = mockTeamState(organizationId, saved, teams, tokenOrganization);

          const result = cloudModule.resolveTeamId(undefined, fallbackToDefault);

          await (expected.error
            ? expect(result).rejects.toThrow(expected.error)
            : expect(result).resolves.toMatchObject({ id: expected.team }));
          expect(state).toEqual({
            organizationId: expected.organizationId ?? organizationId,
            saved: expected.saved,
          });
        },
      );
    });

    describe('resolveTeamFromIdentifier', () => {
      const teams = [
        team('other-default', 'org-2', '2022'),
        team('own-default', 'org-1', '2023'),
        team('elsewhere', 'org-2', '2024'),
        { ...team('own-name', 'org-1', '2024'), name: 'other-id-name' },
        { ...team('own-slug', 'org-1', '2024'), slug: 'other-id-slug' },
        team('other-id-name', 'org-2', '2024'),
        team('other-id-slug', 'org-2', '2024'),
      ].map((t) => ({ ...t, name: t.id.endsWith('default') ? 'Default' : t.name }));

      it.each([
        ['prefers the current organization when names collide', 'default', 'own-default'],
        ['still finds a team that exists only in another organization', 'elsewhere', 'elsewhere'],
        ['matches an exact ID in any organization', 'other-default', 'other-default'],
        [
          'prefers an exact ID over a name in the current organization',
          'other-id-name',
          'other-id-name',
        ],
        [
          'prefers an exact ID over a slug in the current organization',
          'other-id-slug',
          'other-id-slug',
        ],
      ])('%s', async (_scenario, identifier, expected) => {
        mockTeamState('org-1', {}, teams);

        await expect(cloudModule.resolveTeamFromIdentifier(identifier)).resolves.toMatchObject({
          id: expected,
        });
      });
    });
  });

  describe('getOrgContext', () => {
    const tokenOrganization = { id: 'org-1', name: 'Token Organization' };

    it.each([
      ['org-2', 'org-2', 'Selected Team', 'org-2', 'Selected Team'],
      ['org-2', 'org-1', 'Wrong Team', 'org-2', undefined],
      ['org-1', 'org-1', 'Token Organization', 'Token Organization', undefined],
      [undefined, 'org-1', 'Legacy Team', 'Token Organization', 'Legacy Team'],
    ])(
      'uses the effective organization %s and only its own team',
      async (selected, teamOrg, teamName, organizationName, expectedTeamName) => {
        mockCloudConfig.isEnabled.mockReturnValue(true);
        mockCloudConfig.getCurrentOrganizationId.mockReturnValue(selected);
        mockCloudConfig.getCurrentTeamId.mockImplementation((id) =>
          id === (selected ?? tokenOrganization.id) ? 'team-id' : undefined,
        );
        mockFetchWithProxy
          .mockResolvedValueOnce(Response.json({ organization: tokenOrganization }))
          .mockResolvedValueOnce(
            Response.json([{ id: 'team-id', name: teamName, organizationId: teamOrg }]),
          );

        await expect(cloudModule.getOrgContext()).resolves.toEqual({
          organizationName,
          teamName: expectedTeamName,
        });
        expect(mockCloudConfig.getCurrentTeamId).toHaveBeenCalledWith(
          selected ?? tokenOrganization.id,
        );
      },
    );

    it('still names the selected organization when team lookup fails', async () => {
      mockCloudConfig.isEnabled.mockReturnValue(true);
      mockCloudConfig.getCurrentOrganizationId.mockReturnValue('org-2');
      mockCloudConfig.getCurrentTeamId.mockReturnValue('team-id');
      mockFetchWithProxy
        .mockResolvedValueOnce(Response.json({ organization: tokenOrganization }))
        .mockResolvedValueOnce(new Response(null, { status: 503 }));

      await expect(cloudModule.getOrgContext()).resolves.toEqual({ organizationName: 'org-2' });
    });
  });

  describe('checkCloudPermissions', () => {
    beforeEach(() => {
      mockCloudConfig.isEnabled.mockReturnValue(true);
      mockCheckServerFeatureSupport.mockResolvedValue(true);
    });

    it('should return early when cloud config is not enabled', async () => {
      mockCloudConfig.isEnabled.mockReturnValue(false);

      await expect(
        checkCloudPermissions({ providers: ['test-provider'] }),
      ).resolves.toBeUndefined();

      expect(mockCheckServerFeatureSupport).not.toHaveBeenCalled();
      expect(mockFetchWithProxy).not.toHaveBeenCalled();
    });

    it('should return early with warning when no providers specified', async () => {
      await expect(checkCloudPermissions({})).resolves.toBeUndefined();

      expect(mockCheckServerFeatureSupport).not.toHaveBeenCalled();
      expect(mockFetchWithProxy).not.toHaveBeenCalled();
    });

    it('should return early when server feature is not supported', async () => {
      mockCheckServerFeatureSupport.mockResolvedValue(false);

      await expect(
        checkCloudPermissions({ providers: ['test-provider'] }),
      ).resolves.toBeUndefined();

      expect(mockCheckServerFeatureSupport).toHaveBeenCalledWith(
        'config-permission-check-endpoint',
        '2025-09-03T14:49:11Z',
      );
      expect(mockFetchWithProxy).not.toHaveBeenCalled();
    });

    it('should pass when permissions check succeeds', async () => {
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ success: true }),
      } as Response);

      await expect(
        checkCloudPermissions({ providers: ['test-provider'] }),
      ).resolves.toBeUndefined();

      expect(mockFetchWithProxy).toHaveBeenCalledWith(
        'https://api.example.com/api/v1/permissions/check',
        {
          method: 'POST',
          body: JSON.stringify({ config: { providers: ['test-provider'] } }),
          headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
        },
      );
    });

    it('should throw ConfigPermissionError when response is 403', async () => {
      const errorData = {
        errors: [
          { type: 'permission', id: 'access_denied', message: 'Access denied' },
          {
            type: 'permission',
            id: 'insufficient_permissions',
            message: 'Insufficient permissions',
          },
        ],
      };
      mockFetchWithProxy.mockResolvedValue({
        ok: false,
        status: 403,
        json: () => Promise.resolve(errorData),
      } as Response);

      await expect(checkCloudPermissions({ providers: ['test-provider'] })).rejects.toThrow(
        ConfigPermissionError,
      );

      await expect(checkCloudPermissions({ providers: ['test-provider'] })).rejects.toThrow(
        'Permission denied: permission access_denied: Access denied, permission insufficient_permissions: Insufficient permissions',
      );
    });

    it('should throw ConfigPermissionError when response is 403 with single error', async () => {
      const errorData = { error: 'Single error message' };
      mockFetchWithProxy.mockResolvedValue({
        ok: false,
        status: 403,
        json: () => Promise.resolve(errorData),
      } as Response);

      await expect(checkCloudPermissions({ providers: ['test-provider'] })).rejects.toThrow(
        ConfigPermissionError,
      );

      await expect(checkCloudPermissions({ providers: ['test-provider'] })).rejects.toThrow(
        'Permission denied: config unknown: Single error message',
      );
    });

    it('should throw ConfigPermissionError when response is 403 with malformed JSON', async () => {
      mockFetchWithProxy.mockResolvedValue({
        ok: false,
        status: 403,
        json: () => Promise.reject(new Error('Invalid JSON')),
      } as Response);

      await expect(checkCloudPermissions({ providers: ['test-provider'] })).rejects.toThrow(
        ConfigPermissionError,
      );

      await expect(checkCloudPermissions({ providers: ['test-provider'] })).rejects.toThrow(
        'Permission denied: config unknown: Unknown error',
      );
    });

    it.each([
      { body: null },
      { body: false },
      { body: 0 },
      { body: 'Forbidden' },
      { body: [] },
      { body: [{ message: 'Forbidden' }] },
      { body: { errors: [null] } },
      { body: { errors: [false] } },
      { body: { errors: [[]] } },
      { body: { errors: [{}] } },
      { body: { errors: [{ type: 'permission', id: 'denied', message: null }] } },
    ])('rejects 403 responses with malformed error data: $body', async ({ body }) => {
      mockFetchWithProxy.mockResolvedValueOnce(Response.json(body, { status: 403 }));

      const result = checkCloudPermissions({ providers: ['test-provider'] });
      await expect(result).rejects.toBeInstanceOf(ConfigPermissionError);
      await expect(result).rejects.toThrow('Permission denied: config unknown: Unknown error');
    });

    it.each([
      { body: {} },
      { body: { errors: [] } },
      { body: { errors: null } },
      { body: { error: { message: 'Forbidden' } } },
    ])('uses a fallback message for missing error details: $body', async ({ body }) => {
      mockFetchWithProxy.mockResolvedValueOnce(Response.json(body, { status: 403 }));

      const result = checkCloudPermissions({ providers: ['test-provider'] });
      await expect(result).rejects.toBeInstanceOf(ConfigPermissionError);
      await expect(result).rejects.toThrow(
        'Permission denied: config unknown: Permission check failed',
      );
    });

    it('preserves legacy and structured error messages in a 403 response', async () => {
      mockFetchWithProxy.mockResolvedValueOnce(
        Response.json(
          {
            errors: [
              'Legacy error',
              { type: 'permission', id: 'access_denied', message: 'Access denied' },
            ],
          },
          { status: 403 },
        ),
      );

      const result = checkCloudPermissions({ providers: ['test-provider'] });
      await expect(result).rejects.toBeInstanceOf(ConfigPermissionError);
      await expect(result).rejects.toThrow(
        'Permission denied: config unknown: Legacy error, permission access_denied: Access denied',
      );
    });

    it('continues for a non-403 response with malformed error data', async () => {
      mockFetchWithProxy.mockResolvedValueOnce(Response.json(null, { status: 500 }));

      await expect(
        checkCloudPermissions({ providers: ['test-provider'] }),
      ).resolves.toBeUndefined();
    });

    it('should log warning and continue for non-403 errors', async () => {
      const errorData = {
        errors: [{ type: 'server', id: 'internal_error', message: 'Server error' }],
      };
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: () => Promise.resolve(errorData),
      } as Response);

      await expect(
        checkCloudPermissions({ providers: ['test-provider'] }),
      ).resolves.toBeUndefined();
    });

    it('should throw ConfigPermissionError when result contains errors', async () => {
      const resultWithErrors = {
        errors: [
          { type: 'config', id: 'validation_failed', message: 'Config validation failed' },
          { type: 'config', id: 'invalid_provider', message: 'Invalid provider' },
        ],
      };
      mockFetchWithProxy.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve(resultWithErrors),
      } as Response);

      await expect(checkCloudPermissions({ providers: ['test-provider'] })).rejects.toThrow(
        ConfigPermissionError,
      );

      await expect(checkCloudPermissions({ providers: ['test-provider'] })).rejects.toThrow(
        'Not able to continue with config: config validation_failed: Config validation failed, config invalid_provider: Invalid provider',
      );
    });

    it('should pass when result contains empty errors array', async () => {
      const resultWithEmptyErrors = { errors: [] };
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(resultWithEmptyErrors),
      } as Response);

      await expect(
        checkCloudPermissions({ providers: ['test-provider'] }),
      ).resolves.toBeUndefined();
    });

    it('should log warning and continue when server feature check throws', async () => {
      mockCheckServerFeatureSupport.mockRejectedValue(new Error('Server check failed'));

      await expect(
        checkCloudPermissions({ providers: ['test-provider'] }),
      ).resolves.toBeUndefined();

      expect(mockFetchWithProxy).not.toHaveBeenCalled();
    });

    it('should log warning and continue when fetch throws non-ConfigPermissionError', async () => {
      mockFetchWithProxy.mockRejectedValue(new Error('Network error'));

      await expect(
        checkCloudPermissions({ providers: ['test-provider'] }),
      ).resolves.toBeUndefined();
    });

    it('should re-throw ConfigPermissionError when makeRequest throws ConfigPermissionError', async () => {
      const configError = new ConfigPermissionError('Permission denied');
      mockFetchWithProxy.mockRejectedValue(configError);

      await expect(checkCloudPermissions({ providers: ['test-provider'] })).rejects.toThrow(
        ConfigPermissionError,
      );

      await expect(checkCloudPermissions({ providers: ['test-provider'] })).rejects.toThrow(
        'Permission denied',
      );
    });

    it('should handle complex config object', async () => {
      const complexConfig = {
        providers: ['provider1', 'provider2'],
        prompts: ['prompt1'],
        tests: [{ vars: { input: 'test' } }],
        redteam: { plugins: [{ id: 'plugin1' }] },
      };

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ success: true }),
      } as Response);

      await expect(checkCloudPermissions(complexConfig)).resolves.toBeUndefined();

      // Keep only permission inputs and redteam presence.
      const expectedConfig = {
        providers: ['provider1', 'provider2'],
        redteam: {},
      };
      expect(mockFetchWithProxy).toHaveBeenCalledWith(
        'https://api.example.com/api/v1/permissions/check',
        {
          method: 'POST',
          body: JSON.stringify({ config: expectedConfig }),
          headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
        },
      );
    });

    it('should strip heavy fields from config before sending', async () => {
      const largeConfig: Partial<UnifiedConfig> = {
        providers: ['provider1'],
        prompts: ['prompt1'],
        metadata: { configId: 'config-123', teamId: 'team-456' },
        tests: Array.from({ length: 300 }, (_, i) => ({
          vars: { input: `test-${i}` },
          assert: [{ type: 'contains' as const, value: `expected-${i}` }],
        })),
        scenarios: [
          {
            config: [{ vars: { scenario: 'test' } }],
            tests: [{ vars: { input: 'scenario-test' } }],
          },
        ],
        defaultTest: { vars: { default: 'value' } },
        evaluateOptions: { maxConcurrency: 5 },
        redteam: {
          plugins: [{ id: 'plugin1' as const }, { id: 'plugin2' as const }],
          strategies: [{ id: 'strategy1' as const }],
          purpose: 'A very long purpose string',
        },
      };

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ success: true }),
      } as Response);

      await expect(checkCloudPermissions(largeConfig)).resolves.toBeUndefined();

      const sentBody = JSON.parse((mockFetchWithProxy.mock.calls[0] as any[])[1].body as string);
      const sentConfig = sentBody.config;

      // Keep provider identity and permission metadata.
      expect(sentConfig.providers).toEqual(['provider1']);
      expect(sentConfig.prompts).toBeUndefined();
      expect(sentConfig.metadata).toEqual({ configId: 'config-123', teamId: 'team-456' });

      // Should strip heavy fields
      expect(sentConfig.tests).toBeUndefined();
      expect(sentConfig.scenarios).toBeUndefined();
      expect(sentConfig.defaultTest).toBeUndefined();
      expect(sentConfig.evaluateOptions).toBeUndefined();

      // Should replace redteam with empty object (preserving truthiness)
      expect(sentConfig.redteam).toEqual({});
    });

    it('sends only provider identities and linked targets in the serialized permission request', async () => {
      const linkedTargetId = 'promptfoo://provider/12345678-1234-4123-8123-123456789abc';
      const providerConfig = {
        linkedTargetId,
        apiKey: 'provider-secret',
        headers: { Authorization: 'provider-header-secret' },
      };
      const config: Partial<UnifiedConfig> = {
        providers: [
          linkedTargetId,
          {
            id: 'openai:chat:fixture',
            config: providerConfig,
            env: { OPENAI_API_KEY: 'env-secret' },
          },
          { http: { config: providerConfig } },
          {
            'promptfoo://provider/map-target': {
              id: 'display-name',
              config: { apiKey: 'map-secret' },
            },
          },
          'https://user:url-password@example.test/path?api_key=url-query-secret',
          'webhook:https://user:url-password@example.test/private-path',
          'exec:python provider.py --api-key private-argument',
          // The Node API also accepts provider instances beyond the YAML schema.
          {
            id: () => 'runtime-fixture',
            callApi: async () => ({ output: 'inert' }),
            config: providerConfig,
          } as unknown as ProviderOptions,
        ],
        metadata: { configId: 'config-123', teamId: 'team-456' },
        env: { OPENAI_API_KEY: 'config-env-secret' },
        prompts: ['private-prompt'],
        redteam: { purpose: 'private-purpose' },
      };
      const original = JSON.stringify(config);
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      } as Response);
      await checkCloudPermissions(config);
      const request = mockFetchWithProxy.mock.calls[0][1]!;
      const body = request.body as string;
      const payload = JSON.parse(body).config;
      expect(payload).toEqual({
        providers: [
          linkedTargetId,
          { id: 'openai:chat:fixture', config: { linkedTargetId } },
          { id: 'http', config: { linkedTargetId } },
          { id: 'promptfoo://provider/map-target' },
          'https',
          'webhook',
          'exec',
          { id: 'runtime-fixture', config: { linkedTargetId } },
        ],
        metadata: config.metadata,
        redteam: {},
      });
      for (const secret of [
        'provider-secret',
        'provider-header-secret',
        'env-secret',
        'map-secret',
        'url-password',
        'private-path',
        'url-query-secret',
        'config-env-secret',
        'private-prompt',
        'private-purpose',
      ]) {
        expect(body).not.toContain(secret);
      }
      expect(request.headers).toEqual({
        Authorization: 'Bearer test-api-key',
        'Content-Type': 'application/json',
      });
      expect(JSON.stringify(config)).toBe(original);
    });

    it('keeps network endpoint credentials out of permission checks for every provider form', async () => {
      const endpoint = 'example.test/private-route?code=fixture-access-key#private-fragment';
      const linkedTargetId = 'promptfoo://provider/87654321-4321-4321-8321-123456789abc';
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      } as Response);
      await checkCloudPermissions({
        providers: [
          `https://${endpoint}`,
          { id: `http://${endpoint}`, config: { linkedTargetId } },
          { [`ws://${endpoint}`]: {} },
          { [`https://${endpoint}`]: { id: 'local-alias' } },
          { id: () => `wss://${endpoint}` } as unknown as ProviderOptions,
          { [linkedTargetId]: { id: 'display-name' } },
        ],
      });
      const body = JSON.parse(mockFetchWithProxy.mock.calls[0][1]!.body as string);
      expect(body.config.providers).toEqual([
        'https',
        { id: 'http', config: { linkedTargetId } },
        { id: 'ws' },
        { id: 'local-alias' },
        { id: 'wss' },
        { id: linkedTargetId },
      ]);
    });

    it('should handle config with undefined providers', async () => {
      await expect(checkCloudPermissions({ providers: undefined })).resolves.toBeUndefined();

      expect(mockCheckServerFeatureSupport).not.toHaveBeenCalled();
      expect(mockFetchWithProxy).not.toHaveBeenCalled();
    });

    it('should handle config with empty providers array', async () => {
      mockFetchWithProxy.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ success: true }),
      } as Response);

      await expect(checkCloudPermissions({ providers: [] })).resolves.toBeUndefined();

      expect(mockFetchWithProxy).toHaveBeenCalledWith(
        'https://api.example.com/api/v1/permissions/check',
        {
          method: 'POST',
          body: JSON.stringify({ config: { providers: [] } }),
          headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
        },
      );
    });
  });

  describe('validateLinkedTargetId', () => {
    beforeEach(() => {
      mockCloudConfig.isEnabled.mockReturnValue(true);
    });

    it('should accept valid linkedTargetId when cloud is enabled', async () => {
      const validLinkedTargetId = 'promptfoo://provider/12345678-1234-1234-1234-123456789abc';
      const mockProvider = {
        config: {
          id: 'test-provider',
          label: 'Test Provider',
        },
      };

      mockFetchWithProxy.mockResolvedValueOnce({
        json: () => Promise.resolve(mockProvider),
        ok: true,
      } as Response);

      await expect(validateLinkedTargetId(validLinkedTargetId)).resolves.toBeUndefined();

      expect(mockFetchWithProxy).toHaveBeenCalledWith(
        'https://api.example.com/api/v1/providers/12345678-1234-1234-1234-123456789abc',
        {
          method: 'GET',
          body: undefined,
          headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
        },
      );
    });

    it('should warn but not fail when cloud is disabled', async () => {
      mockCloudConfig.isEnabled.mockReturnValue(false);
      const validLinkedTargetId = 'promptfoo://provider/12345678-1234-1234-1234-123456789abc';

      await expect(validateLinkedTargetId(validLinkedTargetId)).resolves.toBeUndefined();

      // Should not make API call when cloud is disabled
      expect(mockFetchWithProxy).not.toHaveBeenCalled();
    });

    it('should throw error for invalid prefix', async () => {
      const invalidPrefix = 'wrong://provider/12345678-1234-1234-1234-123456789abc';

      const promise = validateLinkedTargetId(invalidPrefix);

      await expect(promise).rejects.toThrow('Invalid linkedTargetId format');
      await expect(promise).rejects.toThrow(invalidPrefix);
      await expect(promise).rejects.toThrow('promptfoo://provider/');
      await expect(promise).rejects.toThrow('To get a valid linkedTargetId:');
    });

    it('should throw error when target does not exist in cloud', async () => {
      const validLinkedTargetId = 'promptfoo://provider/12345678-1234-1234-1234-123456789abc';

      mockFetchWithProxy.mockRejectedValueOnce(new Error('Not found'));

      const promise = validateLinkedTargetId(validLinkedTargetId);

      await expect(promise).rejects.toThrow('linkedTargetId not found');
      await expect(promise).rejects.toThrow(validLinkedTargetId);
      await expect(promise).rejects.toThrow('Troubleshooting steps');
      await expect(promise).rejects.toThrow('promptfoo auth status');
    });

    it('should throw error when API returns non-ok response', async () => {
      const validLinkedTargetId = 'promptfoo://provider/12345678-1234-1234-1234-123456789abc';

      mockFetchWithProxy.mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
      } as Response);

      const promise = validateLinkedTargetId(validLinkedTargetId);

      await expect(promise).rejects.toThrow('linkedTargetId not found');
      await expect(promise).rejects.toThrow(validLinkedTargetId);
      await expect(promise).rejects.toThrow('Troubleshooting steps');
    });

    it('should accept any ID format after valid prefix (defers to cloud)', async () => {
      // Cloud API will validate the actual format - we just check prefix
      const linkedTargetId = 'promptfoo://provider/any-id-format-here';
      const mockProvider = {
        config: {
          id: 'test-provider',
        },
      };

      mockFetchWithProxy.mockResolvedValueOnce({
        json: () => Promise.resolve(mockProvider),
        ok: true,
      } as Response);

      await expect(validateLinkedTargetId(linkedTargetId)).resolves.toBeUndefined();

      expect(mockFetchWithProxy).toHaveBeenCalledWith(
        'https://api.example.com/api/v1/providers/any-id-format-here',
        {
          method: 'GET',
          body: undefined,
          headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
        },
      );
    });
  });
});
