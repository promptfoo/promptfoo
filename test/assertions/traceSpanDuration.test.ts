import { describe, expect, it } from 'vitest';
import { createTrace, runTraceAssertion } from '../factories/trace';

describe('trace-span-duration', () => {
  const type = 'trace-span-duration';
  const trace = createTrace([
    { name: 'llm.chat', startTime: 1000, endTime: 1500 },
    { name: 'llm.pending' },
    { name: 'db.query', endTime: 50 },
    { name: 'api.external', endTime: 3000 },
    { name: 'cache.lookup', endTime: 5 },
    { name: 'search', endTime: 1200 },
  ]);

  it('grades more spans than the function argument limit', async () => {
    const spans = Array.from({ length: 200_000 }, (_, i) => ({
      name: 'operation',
      endTime: i === 199_999 ? 750 : 1,
    }));
    const result = await runTraceAssertion({ type, value: { max: 1000 } }, createTrace(spans));
    expect(result.pass).toBe(true);
    expect(result.reason).toContain('200000 spans');
    expect(result.reason).toContain('max: 750ms');
  });

  it('applies the inclusive limit to completed matching spans', async () => {
    const assertion = { type, value: { pattern: 'llm.*', max: 500 } } as const;
    const result = await runTraceAssertion(assertion, trace);
    expect(result).toMatchObject({ pass: true, score: 1, assertion });
    expect(result.reason).toContain('1 spans');
    expect(result.reason).toContain('max: 500ms');
  });

  it('counts every violation and reports the three slowest in descending order', async () => {
    const result = await runTraceAssertion({ type, value: { max: 5 } }, trace);
    expect(result).toMatchObject({ pass: false, score: 0 });
    expect(result.reason).toContain('4 span(s)');
    expect(result.reason).toContain('api.external (3000ms), search (1200ms), llm.chat (500ms)');
    expect(result.reason).not.toContain('db.query');
  });

  it.each([
    [0, 5, true],
    [50, 500, true],
    [90, 3000, false],
  ])('uses the duration at percentile %i', async (percentile, duration, pass) => {
    const result = await runTraceAssertion({ type, value: { max: 500, percentile } }, trace);
    expect(result).toMatchObject({ pass, score: pass ? 1 : 0 });
    expect(result.reason).toContain(`${percentile}th percentile duration (${duration}ms)`);
    if (!pass) {
      expect(result.reason).toContain('api.external (3000ms)');
    }
  });

  it('accepts percentile 100 on a single span', async () => {
    const result = await runTraceAssertion(
      { type, value: { max: 500, percentile: 100, pattern: 'llm.chat' } },
      trace,
    );
    expect(result).toMatchObject({
      pass: true,
      reason: expect.stringContaining('100th percentile duration (500ms)'),
    });
  });

  it('distinguishes an empty trace from an unavailable trace', async () => {
    const assertion = { type, value: { max: 500 } } as const;
    expect(await runTraceAssertion(assertion, createTrace([]))).toMatchObject({
      pass: true,
      score: 1,
      reason: expect.stringContaining('No spans'),
    });
    await expect(runTraceAssertion(assertion)).rejects.toThrow('No trace data available');
  });

  it.each(['invalid', { pattern: '*' }])('requires a duration limit on %j', async (value) => {
    await expect(runTraceAssertion({ type, value }, trace)).rejects.toThrow('max property');
  });

  it.each([-5, 150, Number.NaN, '95'])('rejects invalid percentile %s', async (percentile) => {
    await expect(
      runTraceAssertion({ type, value: { max: 1000, percentile } }, trace),
    ).rejects.toThrow('percentile must be a number between 0 and 100');
  });

  it.each([
    ['llm.chat', 500, false, 'within 500ms'],
    ['llm.chat', 499, true, 'exceed duration threshold 499ms'],
    ['llm.pending', 100, false, 'No spans found'],
    ['missing', 100, false, 'No spans found'],
  ] as const)(
    'negates %s at %sms while preserving the measurement',
    async (pattern, max, pass, reason) => {
      const result = await runTraceAssertion(
        { type: 'not-trace-span-duration', value: { pattern, max } },
        trace,
      );
      expect(result).toMatchObject({
        pass,
        score: pass ? 1 : 0,
        reason: expect.stringContaining(reason),
      });
    },
  );

  it.each([type, 'not-trace-span-duration'] as const)(
    'checks %s limits even without matching spans',
    async (type) => {
      for (const max of [-1, Infinity, NaN]) {
        await expect(
          runTraceAssertion({ type, value: { pattern: 'missing', max } }, trace),
        ).rejects.toThrow('finite non-negative number');
      }
      await expect(runTraceAssertion({ type, value: { max: 0.5 } })).rejects.toThrow(
        'No trace data available',
      );
    },
  );
});
