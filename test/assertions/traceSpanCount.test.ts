import { describe, expect, it } from 'vitest';
import { createTrace, runTraceAssertion } from '../factories/trace';

describe('trace-span-count', () => {
  const type = 'trace-span-count';
  const trace = createTrace([{ name: 'llm.chat' }, { name: 'llm.coat' }, { name: 'db.query' }]);

  it.each([
    [{ min: 2 }, true, 'at least 2'],
    [{ max: 2 }, true, 'at most 2'],
    [{ min: 1, max: 3 }, true, '1-3'],
    [{ min: 3 }, false, 'at least 3'],
    [{ min: 0, max: 0 }, false, 'at most 0'],
  ])('grades matching spans with bounds %j', async (bounds, pass, expected) => {
    const assertion = { type, value: { pattern: 'LLM.c?at', ...bounds } } as const;
    const result = await runTraceAssertion(assertion, trace);
    expect(result).toMatchObject({ pass, score: pass ? 1 : 0, assertion });
    expect(result.reason).toContain('Found 2 spans');
    expect(result.reason).toContain(expected);
    expect(result.reason).toContain('llm.chat, llm.coat');
    expect(result.reason).not.toContain('db.query');
  });

  it('distinguishes an empty trace from an unavailable trace', async () => {
    const assertion = { type, value: { pattern: '*', max: 0 } } as const;
    expect(await runTraceAssertion(assertion, createTrace([]))).toMatchObject({
      pass: true,
      score: 1,
      reason: expect.stringContaining('Found 0 spans'),
    });
    await expect(runTraceAssertion(assertion)).rejects.toThrow('No trace data available');
  });

  it.each(['invalid', { min: 1 }, { pattern: '' }])(
    'requires a pattern on the value object %j',
    async (value) => {
      await expect(runTraceAssertion({ type, value }, trace)).rejects.toThrow('pattern property');
    },
  );

  const literal = 'test[0](1).price$100+a^b|path\\file';

  it.each([
    ['LLM.c?at', ['llm.chat', 'xllm.chat', 'llm.chat.x', 'llmXchat', 'llm.cat', 'llm.chaat']],
    ['api.*.users.*', ['api.v2.client.users.get', 'api.v2.posts.get']],
    ['call*', ['call']],
    [literal, [literal, 'test01']],
  ] as const)('counts only the first span for %s', async (pattern, names) => {
    const trace = createTrace(names.map((name) => ({ name })));
    const result = await runTraceAssertion({ type, value: { pattern, min: 1, max: 1 } }, trace);
    expect(result.pass).toBe(true);
    expect(result.reason).toContain('Matched spans: ' + names[0]);
  });

  it('requires each filter to match the own literal attribute with the exact type and value', async () => {
    const name = 'execute_tool';
    const key = 'gen_ai.tool.name';
    const fields = { [key]: 'search*', cached: false, retries: 0 };
    const own = { ...fields, ['__proto__']: 'literal' };
    const trace = createTrace([
      { name, attributes: own },
      { name: 'agent', attributes: own },
      { name, attributes: Object.create(own) },
      { name, attributes: { ...fields, [key]: 'SEARCH*' } },
      { name, attributes: { ...fields, [key]: 'searches' } },
      { name, attributes: { ...fields, retries: '0' } },
      { name, attributes: { ...fields, cached: 'false' } },
      { name, attributes: { cached: false, retries: 0, gen_ai: { tool: { name: 'search*' } } } },
      { name },
    ]);
    const count = (expected: number, attributes: Record<string, unknown>) =>
      runTraceAssertion(
        {
          type,
          value: { pattern: 'execute_*', attributes, min: expected, max: expected },
        },
        trace,
      );
    expect((await count(1, fields)).pass).toBe(true);
    expect((await count(1, { ['__proto__']: 'literal' })).pass).toBe(true);
    expect((await count(0, { missing: false })).pass).toBe(true);
    expect((await count(8, {})).pass).toBe(true);
  });

  it.each([
    { attributes: null },
    { attributes: [] },
    { attributes: false },
    { attributes: new Map() },
    { attributes: { tool: null } },
    { attributes: { tool: [] } },
    { attributes: { tool: {} } },
    { attributes: { tool: undefined } },
    { attributes: { retries: Number.NaN } },
    { attributes: { retries: Infinity } },
  ])(
    'rejects invalid attribute filter $attributes even on an empty trace',
    async ({ attributes }) => {
      const assertion = { type, value: { pattern: '*', attributes, max: 0 } } as const;
      await expect(runTraceAssertion(assertion, createTrace([]))).rejects.toThrow(
        'attributes must be an object with string, boolean, or finite number values',
      );
    },
  );

  it.each([1, 2])(
    'negates the count verdict without changing the measured reason (max %s)',
    async (max) => {
      const value = { pattern: 'llm.*', max };
      const result = await runTraceAssertion({ type: 'not-trace-span-count', value }, trace);
      expect(result).toMatchObject({ pass: max === 1, score: max === 1 ? 1 : 0 });
      expect(result.reason).toContain('Found 2 spans');
      expect(result.reason).toContain('at most ' + max);
    },
  );

  it.each([type, 'not-trace-span-count'] as const)(
    'rejects invalid %s bounds before grading',
    async (type) => {
      for (const bounds of [
        { min: -1 },
        { max: -1 },
        { min: 0.5 },
        { max: 1.5 },
        { min: NaN },
        { max: Infinity },
      ]) {
        await expect(
          runTraceAssertion({ type, value: { pattern: '*', ...bounds } }, trace),
        ).rejects.toThrow('non-negative integer');
      }
      await expect(
        runTraceAssertion({ type, value: { pattern: '*', min: 3, max: 2 } }, trace),
      ).rejects.toThrow('minimum must not exceed maximum');
      await expect(runTraceAssertion({ type, value: { pattern: '*', max: 1 } })).rejects.toThrow(
        'No trace data available',
      );
    },
  );
});
