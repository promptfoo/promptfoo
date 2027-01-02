import { expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions';

vi.mock('../../src/util/packageVersion', () => ({ getPackageVersion: () => '0.0.0' }));

it.each([
  ['meteor', 'automobile'],
  ['not-meteor', 'automobile'],
  ['not-meteor', ''],
] as const)(
  'returns installation instructions for %s on %j with incompatible Natural',
  async (type, output) => {
    const assertion = { type, value: 'car' } as const;
    const result = await runAssertion({
      assertion,
      test: {},
      providerResponse: { output },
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
