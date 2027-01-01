import { describe, expect, it } from 'vitest';
import { getRateLimitKey } from '../../src/scheduler/rateLimitKey';
import { createMockProvider } from '../factories/provider';

function poolKey(config?: Record<string, unknown>, id = 'model') {
  return getRateLimitKey(createMockProvider({ id, config }));
}

describe('getRateLimitKey', () => {
  it('uses the model ID without pool configuration', () => {
    expect(poolKey()).toBe('model');
    expect(poolKey({ apiKey: '', temperature: 0.7, maxTokens: 100 })).toBe('model');
  });

  it('includes the model ID and protects credentials in diagnostic keys', () => {
    const config = {
      apiKey: 'sk-secret-tail',
      apiBaseUrl: 'https://example.com/v1?api_key=gateway-secret',
    };
    const key = poolKey(config, 'custom:model/v1.2-beta');
    expect(key).toMatch(/^custom:model\/v1\.2-beta/);
    expect(key).not.toMatch(/secret|tail/);
    expect(key).not.toBe(poolKey(config, 'other'));
  });

  const config = {
    // Both credentials end in 731. With apiKey alone, their pool hashes both start with ab70.
    apiKey: 'key-7731',
    apiBaseUrl: 'https://api.example.com',
    region: 'us-east-1',
    organization: 'org-1',
  };

  it.each([
    ['apiKey', 'key-8731'],
    ['apiBaseUrl', 'https://other.example.com'],
    ['region', 'eu-west-1'],
    ['organization', 'org-2'],
  ] as const)('separates pools differing in %s alone and in combination', (field, value) => {
    expect(poolKey({ [field]: value })).not.toBe(poolKey({ [field]: config[field] }));
    expect(poolKey({ ...config, [field]: value })).not.toBe(poolKey(config));
  });

  it('shares a pool across reordered config and different generation options', () => {
    const { organization, region, apiBaseUrl, apiKey } = config;
    expect(poolKey({ organization, region, apiBaseUrl, apiKey, temperature: 0.7 })).toBe(
      poolKey(config),
    );
  });
});
