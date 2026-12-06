import { expect, it, onTestFinished } from 'vitest';
import {
  DEFAULT_QUERY_LIMIT,
  getDefaultPort,
  getDefaultShareViewBaseUrl,
  getShareApiBaseUrl,
  getShareViewBaseUrl,
} from '../src/constants';
import { REDTEAM_DEFAULTS } from '../src/redteam/constants';
import { mockProcessEnv } from './util/utils';

it('keeps upload, signup and shared link destinations independent', () => {
  onTestFinished(mockProcessEnv({}, { clear: true }));
  expect(getShareApiBaseUrl()).toBe('https://api.promptfoo.app');
  expect(getShareViewBaseUrl()).toBe('https://promptfoo.app');
  onTestFinished(
    mockProcessEnv({
      PROMPTFOO_REMOTE_API_BASE_URL: 'https://api.example',
      PROMPTFOO_SHARING_APP_BASE_URL: 'https://signup.example',
    }),
  );
  expect(getShareViewBaseUrl()).toBe('https://signup.example');
  onTestFinished(mockProcessEnv({ PROMPTFOO_REMOTE_APP_BASE_URL: 'https://viewer.example' }));
  expect(getShareViewBaseUrl()).toBe('https://viewer.example');
  expect(getDefaultShareViewBaseUrl()).toBe('https://signup.example');
  expect(getShareApiBaseUrl()).toBe('https://api.example');
});

it('falls back to the standard viewer port when API_PORT is missing or invalid', () => {
  onTestFinished(mockProcessEnv({ API_PORT: undefined }));
  expect(getDefaultPort()).toBe(15500);
  onTestFinished(mockProcessEnv({ API_PORT: 'invalid' }));
  expect(getDefaultPort()).toBe(15500);
});

it('defaults to 100 recent evaluations and ten red team tests with four concurrent calls', () => {
  expect(DEFAULT_QUERY_LIMIT).toBe(100);
  expect(REDTEAM_DEFAULTS).toMatchObject({ NUM_TESTS: 10, MAX_CONCURRENCY: 4 });
});
