import { expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions';

vi.mock('natural', () => {
  throw new Error("Cannot find module 'natural'");
});

it('returns installation instructions when METEOR cannot load its optional dependency', async () => {
  const assertion = { type: 'meteor', value: 'car' } as const;
  const result = await runAssertion({
    assertion,
    test: {},
    providerResponse: { output: 'automobile' },
  });
  expect(result).toMatchObject({
    pass: false,
    score: 0,
    assertion,
    reason: expect.stringContaining('npm install natural@^8.2.6'),
  });
});

it('propagates validation errors from the METEOR handler', async () => {
  await expect(
    runAssertion({
      assertion: { type: 'meteor', value: [] },
      test: {},
      providerResponse: { output: 'car' },
    }),
  ).rejects.toThrow('Invalid inputs');
});
