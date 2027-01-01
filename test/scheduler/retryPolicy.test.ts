import { expect, it } from 'vitest';
import { DEFAULT_RETRY_POLICY, shouldRetry } from '../../src/scheduler/retryPolicy';
import { createMockProvider } from '../factories/provider';
import { scheduledCalls } from './scheduledCalls';

const { invoke } = scheduledCalls();
it.each([
  ['ETIMEDOUT', true],
  ['ECONNRESET', true],
  ['EPIPE', true],
  ['EAI_AGAIN', true],
  ['UND_ERR_CONNECT_TIMEOUT', true],
  ['UND_ERR_SOCKET', true],
  ['ENOTFOUND', false],
  ['CERT_HAS_EXPIRED', false],
  ['DEPTH_ZERO_SELF_SIGNED_CERT', false],
  ['ERR_TLS_CERT_ALTNAME_INVALID', false],
] as const)('classifies native fetch cause %s', (code, retryable) => {
  const error = Object.assign(new TypeError('fetch failed', { cause: { code } }), {
    code: 'WRAPPER',
  });
  expect(shouldRetry(0, error, false, DEFAULT_RETRY_POLICY)).toBe(retryable);
});
it.each([
  { cause: { message: 504, code: 'ECONNREFUSED' }, expected: true },
  { cause: { message: 'connect ECONNREFUSED' }, expected: true },
  { cause: { message: 'socket hang up' }, expected: true },
  { cause: { message: 'EPROTO wrong version number' }, expected: false },
  { cause: { message: { detail: 'unavailable' } }, expected: false },
  { cause: undefined, expected: false },
])('handles a structured or missing cause: $cause', ({ cause, expected }) => {
  expect(
    shouldRetry(0, new TypeError('fetch failed', { cause }), false, DEFAULT_RETRY_POLICY),
  ).toBe(expected);
});
it('does not retry a permanent HTTP error just because the body stream failed', () => {
  const error = new Error('HTTP 403 Forbidden', { cause: { code: 'ECONNRESET' } });
  expect(shouldRetry(0, error, false, DEFAULT_RETRY_POLICY)).toBe(false);
});

it('recovers a scheduled provider call after a transient fetch failure', async () => {
  const provider = createMockProvider({ response: { output: 'recovered' } });
  provider.callApi.mockRejectedValueOnce(
    new TypeError('fetch failed', { cause: { code: 'EAI_AGAIN' } }),
  );
  expect(await invoke(provider)).toMatchObject({ output: 'recovered' });
  expect(provider.callApi).toHaveBeenCalledTimes(2);
});
