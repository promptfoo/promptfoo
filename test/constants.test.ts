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

it.each([
  [undefined, 15500],
  ['invalid', 15500],
  ['3000', 3000],
] as const)('resolves the viewer port for API_PORT=%s', (port, expected) => {
  onTestFinished(mockProcessEnv({ API_PORT: port }));
  expect(getDefaultPort()).toBe(expected);
});

it('defaults to 100 recent evaluations and ten red team tests with four concurrent calls', () => {
  expect(DEFAULT_QUERY_LIMIT).toBe(100);
  expect(REDTEAM_DEFAULTS).toMatchObject({ NUM_TESTS: 10, MAX_CONCURRENCY: 4 });
});
