import { describe, expect, it } from 'vitest';
import { createTrace, runTraceAssertion } from '../factories/trace';

describe('trace-error-spans', () => {
  const type = 'trace-error-spans';
  const trace = createTrace([
    { name: 'lookup', statusCode: 2 },
    { name: 'op', statusCode: 200, statusMessage: 'Operation failed' },
    { name: 'cache', attributes: { 'http.status_code': 404 } },
    { name: 'http.request', statusCode: 400 },
    { name: 'parse', statusMessage: 'Exception: Invalid token' },
    { name: 'service', attributes: { 'otel.status_code': 'ERROR' } },
    { name: 'db', attributes: { error: true } },
    { name: 'worker', attributes: { exception: { type: 'RuntimeError' } } },
    { name: 'success.http', statusCode: 200 },
    { name: 'success.otel', statusCode: 1 },
  ]);

  it.each([400, '503', 302])(
    'prefers HTTP response status %s to the legacy status',
    async (status) => {
      const attributes = {
        'http.response.status_code': status,
        'http.status_code': Number(status) < 400 ? 500 : 200,
      };
      const result = await runTraceAssertion({ type }, createTrace([{ name: 'http', attributes }]));
      expect(result.pass).toBe(Number(status) < 400);
    },
  );
  it('counts independent error signals and reports the first three with details', async () => {
    const assertion = { type, value: { max_count: 7 } } as const;
    const result = await runTraceAssertion(assertion, trace);
    expect(result).toMatchObject({ pass: false, score: 0, assertion });
    expect(result.reason).toContain('8 error spans');
    expect(result.reason).toContain('lookup (status: 2), op (Operation failed), cache and 5 more');
  });

  it('defaults to zero tolerated errors', async () => {
    const result = await runTraceAssertion({ type, value: { pattern: 'lookup' } }, trace);
    expect(result).toMatchObject({
      pass: false,
      reason: expect.stringContaining('expected at most 0'),
    });
  });

  it('excludes errors outside the pattern', async () => {
    const result = await runTraceAssertion(
      { type, value: { pattern: 'success.*', max_count: 0 } },
      trace,
    );
    expect(result).toMatchObject({
      pass: true,
      score: 1,
      reason: expect.stringContaining('No errors found in 2 spans'),
    });
  });

  it('accepts a numeric maximum error count', async () => {
    expect(await runTraceAssertion({ type, value: 8 }, trace)).toMatchObject({
      pass: true,
      score: 1,
    });
    expect(await runTraceAssertion({ type, value: 7 }, trace)).toMatchObject({
      pass: false,
      score: 0,
    });
  });

  it('applies the percentage limit even when the error count is within bounds', async () => {
    const result = await runTraceAssertion(
      { type, value: { max_count: 2, max_percentage: 66 } },
      createTrace([
        { name: 'a', statusCode: 500 },
        { name: 'b', statusCode: 403 },
        { name: 'c', statusCode: 200 },
      ]),
    );
    expect(result).toMatchObject({ pass: false, score: 0 });
    expect(result.reason).toContain('66.7%');
    expect(result.reason).toContain('2 errors out of 3 spans');
  });

  it('distinguishes an empty trace from an unavailable trace', async () => {
    expect(await runTraceAssertion({ type }, createTrace([]))).toMatchObject({
      pass: true,
      score: 1,
      reason: expect.stringContaining('No spans'),
    });
    await expect(runTraceAssertion({ type })).rejects.toThrow('No trace data available');
  });

  it.each([
    [{ max_count: 8 }, false, '8 error(s)'],
    [{ max_count: 7 }, true, '8 error spans'],
    [{ max_percentage: 79.5 }, true, '80.0%'],
    [{ pattern: 'missing.*', max_count: 0 }, false, 'No spans found'],
  ] as const)(
    'negates error verdicts for %j and preserves the reason',
    async (value, pass, reason) => {
      const result = await runTraceAssertion({ type: 'not-trace-error-spans', value }, trace);
      expect(result).toMatchObject({
        pass,
        score: pass ? 1 : 0,
        reason: expect.stringContaining(reason),
      });
    },
  );

  it.each([type, 'not-trace-error-spans'] as const)(
    'validates %s bounds before empty matches',
    async (type) => {
      for (const value of [
        -1,
        0.5,
        { max_count: -1 },
        { max_count: NaN },
        { max_count: Infinity },
      ]) {
        await expect(runTraceAssertion({ type, value }, createTrace([]))).rejects.toThrow(
          'non-negative integer',
        );
      }
      for (const max_percentage of [-1, 101, NaN, Infinity]) {
        await expect(runTraceAssertion({ type, value: { max_percentage } }, trace)).rejects.toThrow(
          'between 0 and 100',
        );
      }
      await expect(runTraceAssertion({ type, value: 0 })).rejects.toThrow(
        'No trace data available',
      );
    },
  );
});
