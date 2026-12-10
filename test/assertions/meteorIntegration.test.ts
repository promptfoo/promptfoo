import { expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions';

// Vitest wraps errors from a mock factory. Throw at access time so the
// loader sees the original Node resolution error.
vi.mock('natural/package.json', () => ({
  get default() {
    throw Object.assign(new Error("Cannot find package 'natural'"), {
      code: 'ERR_MODULE_NOT_FOUND',
    });
  },
}));

it.each(['meteor', 'not-meteor'] as const)(
  'returns installation instructions for %s without Natural',
  async (type) => {
    const assertion = { type, value: 'car' } as const;
    const result = await runAssertion({
      assertion,
      test: {},
      providerResponse: { output: 'automobile' },
    });
    expect(result).toMatchObject({
      pass: false,
      score: 0,
      assertion,
      reason: expect.stringContaining('npm install promptfoo natural@^8.2.6'),
    });
    expect(result.reason).toContain('npm install -g promptfoo natural@^8.2.6');
    expect(result.reason).toContain('pnpm, Yarn or Bun');
  },
);

it('propagates validation errors from the METEOR handler', async () => {
  await expect(
    runAssertion({
      assertion: { type: 'meteor', value: [] },
      test: {},
      providerResponse: { output: 'car' },
    }),
  ).rejects.toThrow('Invalid inputs');
});
