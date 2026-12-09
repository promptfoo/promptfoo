import { afterEach, describe, expect, it, vi } from 'vitest';
import { EchoProvider } from '../../../../src/providers/echo';
import { mcpSession } from '../session';

const tool = 'compare_providers';
const testPrompt = 'hello';

describe('comparing providers over MCP', () => {
  const session = mcpSession();
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('compares the maximum ten providers', async () => {
    const providers = Array(10).fill('echo');
    const result = await session.call(tool, { providers, testPrompt });
    expect(result.summary).toMatchObject({
      totalProviders: 10,
      successfulResponses: 10,
      failedResponses: 0,
    });
    expect(result.comparison.map((r: { response: string }) => r.response)).toEqual(
      Array(10).fill('hello'),
    );
  });

  it('rejects oversized input before traversing entries', async () => {
    const providers = Array(11).fill('echo');
    const read = vi.fn(() => {
      throw new Error('oversized input traversed');
    });
    Object.defineProperty(providers, 0, { get: read });
    expect(await session.error(tool, { providers, testPrompt })).toContain('Maximum 10 providers');
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects a single provider and an empty entry', async () => {
    expect(await session.error(tool, { providers: ['echo'], testPrompt })).toContain(
      'At least 2 providers',
    );
    expect(await session.error(tool, { providers: ['echo', ''], testPrompt })).toContain(
      'providers',
    );
  });

  it('returns the successful result when a sibling exceeds the default deadline', async () => {
    vi.useFakeTimers();
    const call = vi
      .spyOn(EchoProvider.prototype, 'callApi')
      .mockImplementationOnce(() => new Promise(() => {}));
    const pending = session.call(tool, { providers: ['echo', 'echo'], testPrompt });
    await vi.advanceTimersByTimeAsync(30000);
    expect(call).toHaveBeenCalledTimes(2);
    const data = await pending;
    expect(data.summary).toMatchObject({ successfulResponses: 1, failedResponses: 1 });
    expect(data.comparison).toMatchObject([
      { success: false, error: expect.stringContaining('Provider'), responseTime: 30000 },
      { success: true, response: 'hello' },
    ]);
  });
});
