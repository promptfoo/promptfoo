import { describe, expect, it, vi } from 'vitest';
import { HttpProvider } from '../../../src/providers/http';
import { withPrivateRangeGuard } from '../../../src/util/fetch/guardContext';
import { call, sent, sentJson } from './setup';

vi.mock('node:dns/promises', () => ({
  lookup: async () => [{ address: '93.184.216.34', family: 4 }],
}));

describe('HttpProvider guarded diagnostic templates', () => {
  it('interpolates raw body data once and preserves JSON escaping', async () => {
    const provider = new HttpProvider('http://example.com', {
      config: {
        request:
          'POST / HTTP/1.1\r\nHost: example.com\r\nContent-Type: application/json\r\n\r\n{"input":"{{ prompt }}"}',
      },
    });
    const input = 'say "hello"\n{{ sample }}';

    await withPrivateRangeGuard(() => call(provider, input));

    expect(sentJson()).toEqual({ input });
  });

  it('keeps normal HTTP fields and a session variable available in a guarded call', async () => {
    const provider = new HttpProvider('http://example.com', {
      config: {
        method: 'POST',
        body: { input: '{{ prompt }}' },
        headers: { 'x-session': '{{ sessionId }}' },
      },
    });

    await withPrivateRangeGuard(() =>
      call(provider, 'hello', {
        prompt: { raw: 'hello', label: 'hello' },
        vars: { sessionId: 'session1' },
      }),
    );

    expect(sent().headers.get('x-session')).toBe('session1');
    expect(sentJson()).toEqual({ input: 'hello' });
  });

  it('refuses expressions in a guarded raw request and keeps ordinary filters available', async () => {
    const provider = new HttpProvider('http://example.com', {
      config: {
        request:
          'POST / HTTP/1.1\r\nHost: example.com\r\nContent-Type: application/json\r\n\r\n{"input":"{{ prompt | upper }}"}',
      },
    });

    await expect(withPrivateRangeGuard(() => call(provider, 'hello'))).rejects.toThrow(
      'PROMPTFOO_BLOCK_PRIVATE_RANGES',
    );
    expect(fetch).not.toHaveBeenCalled();
    await call(provider, 'hello');
    expect(sentJson()).toEqual({
      input: 'HELLO',
    });
  });
});
