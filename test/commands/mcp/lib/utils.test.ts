import { afterEach, expect, it, vi } from 'vitest';
import {
  createToolResponse,
  truncateText,
  withTimeout,
} from '../../../../src/commands/mcp/lib/utils';

afterEach(() => vi.useRealTimers());

it('serializes a falsy tool result and omits data from an error response', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const timestamp = '2026-01-01T00:00:00.000Z';
  vi.setSystemTime(new Date(timestamp));
  const ok = createToolResponse('tool', true, false);
  expect(JSON.parse(ok.content[0].text)).toEqual({
    tool: 'tool',
    success: true,
    timestamp,
    data: false,
  });
  const failure = createToolResponse('tool', false, { secret: 'private' }, 'denied');
  expect(JSON.parse(failure.content[0].text)).toEqual({
    tool: 'tool',
    success: false,
    timestamp,
    error: 'denied',
  });
});

it('preserves early results and failures and releases their deadlines', async () => {
  vi.useFakeTimers();
  expect(await withTimeout(Promise.resolve(0), 5000, 'expired')).toBe(0);
  const error = new Error('failed');
  await expect(withTimeout(Promise.reject(error), 5000, 'expired')).rejects.toBe(error);
  expect(vi.getTimerCount()).toBe(0);
});

it('uses an ellipsis only when there is space for it and a text prefix', () => {
  expect(truncateText('hello', -1)).toBe('');
  expect(truncateText('hello', 3)).toBe('hel');
  expect(truncateText('hello', 4)).toBe('h...');
  expect(truncateText('hello', 5)).toBe('hello');
});
