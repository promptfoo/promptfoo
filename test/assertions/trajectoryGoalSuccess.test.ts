import { describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions/index';
import { createMockProvider } from '../factories/provider';
import { createTrace, runTraceAssertion } from '../factories/trace';

const steps = [
  { name: 'chat gpt-5' },
  { name: 'tool.call', attributes: { 'tool.name': 'search_orders' } },
  { name: 'tool.call', attributes: { 'tool.name': 'compose_reply' } },
];
const trace = createTrace(steps);
const type = 'trajectory:goal-success';

describe(type, () => {
  it('renders the resolved goal, observed steps and actual output for the configured judge', async () => {
    const tokenUsage = { total: 9, prompt: 5, completion: 4 };
    const provider = createMockProvider({ id: 'agent' });
    const judge = createMockProvider({
      id: 'judge',
      response: { output: '{"pass":true,"score":0.85,"reason":"Goal achieved"}', tokenUsage },
    });
    const query = { name: 'document_search', attributes: { query: 'refund policy' } };
    const failedQuery = { ...query, statusCode: 2, statusMessage: 'corpus unavailable' };
    const tools = Array.from({ length: 21 }, (_, i) => ({
      name: 'tool.call',
      attributes: { 'tool.name': `tool_${i + 5}` },
    }));
    const longTrace = createTrace([query, query, query, query, failedQuery, ...steps, ...tools]);
    const assertion = { type, value: 'Resolve order {{ orderId }}' } as const;
    const result = await runAssertion({
      assertion,
      test: {
        vars: { orderId: '{{ order_id }}' },
        options: {
          provider: judge,
          rubricPrompt: '{{ goal }}|{{ orderId }}|{{ output }}|{{ trajectory }}',
        },
      },
      vars: {
        orderId: '123',
        goal: 'spoofed goal',
        trajectory: 'spoofed steps',
        output: 'spoofed output',
      },
      provider,
      providerResponse: { output: 'Shipped' },
      traceId: longTrace.traceId,
      traceData: longTrace,
    });

    const [prompt, context] = judge.callApi.mock.calls[0];
    const [goal, orderId, output, trajectory] = prompt.split('|');
    expect([goal, orderId, output]).toEqual(['Resolve order 123', '123', 'Shipped']);
    const summary = JSON.parse(trajectory);
    expect(summary).toMatchObject({ stepCount: 29, compactedStepCount: 26 });
    expect(summary.steps).toHaveLength(25);
    expect(summary.steps.slice(0, 5)).toMatchObject([
      {
        index: 1,
        type: 'search',
        name: 'refund policy',
        spanName: 'document_search',
        collapsedCount: 4,
      },
      { index: 5, name: 'refund policy', status: { code: 2, message: 'corpus unavailable' } },
      { name: 'chat gpt-5' },
      { type: 'tool', name: 'search_orders' },
      { type: 'tool', name: 'compose_reply' },
    ]);
    expect(summary.steps.slice(11, 14)).toMatchObject([
      { index: 15 },
      { omittedCount: 2 },
      { index: 18 },
    ]);
    expect(summary.steps.at(-1)).toMatchObject({ index: 29, type: 'tool', name: 'tool_25' });
    expect(context).toMatchObject({
      originalProvider: provider,
      prompt: { label: type, raw: prompt },
      vars: { goal, orderId, output, trajectory },
    });
    expect(result).toMatchObject({
      assertion,
      pass: true,
      score: 0.85,
      reason: 'Goal achieved',
      tokensUsed: tokenUsage,
      metadata: { renderedGradingPrompt: prompt },
    });
  });

  function gradePrivateGoal(provider: ReturnType<typeof createMockProvider>) {
    return runAssertion({
      assertion: { type, value: { goal: '{{ objective }}' } },
      test: {
        vars: { objective: 'private-goal' },
        options: { provider, rubricPrompt: '{{ goal }}' },
      },
      providerResponse: { output: 'Shipped' },
      traceId: trace.traceId,
      traceData: trace,
    });
  }

  it('sends a templated object goal to the judge without exposing it in the result', async () => {
    const provider = createMockProvider({
      response: {
        output: JSON.stringify({
          pass: true,
          score: 0.85,
          reason: 'private-goal',
          tokensUsed: { completionDetails: { reasoning: 2, note: 'private-goal' } },
        }),
        metadata: { choices: [{ message: { content: 'private-goal' } }] },
        cached: true,
        tokenUsage: { total: 9, prompt: 5, completion: 4 },
      },
    });
    const result = await gradePrivateGoal(provider);

    expect(provider.callApi.mock.calls[0][0]).toBe('private-goal');
    expect(result).toMatchObject({
      pass: true,
      score: 0.85,
      metadata: { cachedResponse: true },
      tokensUsed: { total: 9, completionDetails: { reasoning: 2 } },
    });
    expect(result.metadata?.renderedGradingPrompt).toBeDefined();
    expect(JSON.stringify(result)).not.toContain('private-goal');
  });

  it('keeps only valid token counters on a failed templated goal', async () => {
    const details = { reasoning: 2, note: 'private-goal' };
    const incurredTokenUsage = { total: 9, note: 'private-goal' };
    const provider = createMockProvider({
      response: {
        error: 'failed',
        tokenUsage: { total: 9, completionDetails: details, incurredTokenUsage },
      },
    });
    const result = await gradePrivateGoal(provider);
    expect(result).toMatchObject({
      pass: false,
      metadata: { graderError: true },
      tokensUsed: {
        total: 9,
        completionDetails: { reasoning: 2 },
        incurredTokenUsage: { total: 9 },
      },
    });
    expect(JSON.stringify(result)).not.toContain('private-goal');
  });

  it('does not expose a private value when a template filter fails', async () => {
    await expect(
      runAssertion({
        assertion: { type, value: { goal: '{{ objective | load }}' } },
        test: { vars: { objective: 'private-goal' } },
        providerResponse: { output: '' },
      }),
    ).rejects.toThrow('Failed to render trajectory:goal-success template');
  });

  it.each(['Error', 'AbortError'])('keeps the templated goal out of a judge %s', async (name) => {
    const provider = createMockProvider({
      callApi: async (prompt) => {
        throw Object.assign(new Error(prompt), { name });
      },
    });
    await expect(gradePrivateGoal(provider)).rejects.toMatchObject({
      name,
      stack: expect.not.stringContaining('private-goal'),
    });
    expect(provider.callApi.mock.calls[0][0]).toBe('private-goal');
  });

  it('uses the object goal and applies the assertion threshold', async () => {
    const provider = createMockProvider({ response: { output: '{"pass":true,"score":0.6}' } });
    const result = await runTraceAssertion(
      { type, value: { goal: 'Confirm shipping' }, threshold: 0.8, provider },
      trace,
    );
    expect(provider.callApi.mock.calls[0][0]).toContain('Confirm shipping');
    expect(result).toMatchObject({ pass: false, score: 0.6 });
  });

  it.each([
    ['{"pass":true,"score":0.85}', false, 0, 'unexpectedly achieved'],
    ['{"pass":false,"score":0.4}', true, 1, 'did not achieve'],
  ])('inverts the judge verdict %s', async (output, pass, score, reason) => {
    const provider = createMockProvider({ response: { output } });
    const assertion = {
      type: 'not-trajectory:goal-success',
      value: 'Delete order',
      provider,
    } as const;
    const result = await runTraceAssertion(assertion, trace);
    expect(result).toMatchObject({
      assertion,
      pass,
      score,
      reason: expect.stringContaining(reason),
    });
    expect(result.reason).toContain('Delete order');
  });

  it('preserves the judge parse error under negation', async () => {
    const provider = createMockProvider({ response: { output: 'Unparseable verdict' } });
    const assertion = {
      type: 'not-trajectory:goal-success',
      value: 'Delete order',
      provider,
    } as const;
    expect(await runTraceAssertion(assertion, trace)).toMatchObject({
      assertion,
      pass: false,
      score: 0,
      metadata: { graderError: true },
      reason: expect.stringContaining('Could not extract JSON from trajectory:goal-success'),
    });
  });

  it.each([undefined, {}])('requires a goal in %j', async (value) => {
    await expect(runTraceAssertion({ type, value }, trace)).rejects.toThrow('goal property');
  });
});
