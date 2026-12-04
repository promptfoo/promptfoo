import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Reuse the assertion module to avoid slow module resolution on Windows.
const mockHandleMeteorAssertion = vi.hoisted(() => vi.fn());

vi.mock('../../src/assertions/meteor', () => ({
  handleMeteorAssertion: mockHandleMeteorAssertion,
}));

import { runAssertion } from '../../src/assertions';

describe('METEOR assertion', () => {
  let params: Parameters<typeof runAssertion>[0];

  beforeEach(() => {
    mockHandleMeteorAssertion.mockReset();
    params = {
      assertion: {
        type: 'meteor',
        value: 'Expected output',
        threshold: 0.7,
      },
      test: {},
      providerResponse: { output: 'Actual output' },
    };
  });

  afterEach(() => {
    mockHandleMeteorAssertion.mockReset();
  });

  it('should use the handleMeteorAssertion when natural is available', async () => {
    mockHandleMeteorAssertion.mockResolvedValue({
      pass: true,
      score: 0.85,
      reason: 'METEOR test passed',
      assertion: params.assertion,
    });

    const result = await runAssertion(params);

    expect(mockHandleMeteorAssertion).toHaveBeenCalledWith(
      expect.objectContaining({
        assertion: params.assertion,
        renderedValue: 'Expected output',
        outputString: 'Actual output',
      }),
    );
    expect(result.pass).toBe(true);
    expect(result.score).toBe(0.85);
    expect(result.reason).toBe('METEOR test passed');
    expect(result.assertion).toBe(params.assertion);
  });

  it.each([
    new Error('Some other error'),
    Object.assign(new Error("Cannot find module 'natural-binding'"), { code: 'MODULE_NOT_FOUND' }),
    new Error('METEOR requires natural@runtime: unexpected dependency error'),
  ])('preserves unexpected handler errors: $message', async (error) => {
    mockHandleMeteorAssertion.mockRejectedValue(error);

    await expect(runAssertion(params)).rejects.toBe(error);
  });
});
