import { expect, it } from 'vitest';
import {
  buildJudgeTrajectorySummary,
  extractTrajectorySteps,
  summarizeTrajectoryForJudge,
} from '../../src/assertions/trajectoryUtils';
import { isRelevantSpan } from '../../src/tracing/spanFilter';
import { getToolNameFromAttributes } from '../../src/tracing/toolAttributes';
import { createTrace, runTraceAssertion } from '../factories/trace';

function observation(type: string, extra: Record<string, unknown> = {}, name = 'read') {
  return {
    spanId: 's',
    startTime: 0,
    name,
    attributes: {
      'langfuse.observation.type': type,
      'langfuse.observation.input': '{"target":"ci.log"}',
      ...extra,
    },
  };
}

function step(span: ReturnType<typeof observation>) {
  return extractTrajectorySteps({
    traceId: 'trace',
    evaluationId: 'evaluation',
    testCaseId: 'case',
    spans: [span],
  })[0];
}

it('recognizes raw Langfuse tool observations without a separate tool name attribute', () => {
  const span = observation('tool');
  expect(isRelevantSpan(span)).toBe(true);
  expect(step(span)).toMatchObject({ type: 'tool', name: 'read', args: { target: 'ci.log' } });
});

it('distinguishes tools that return identical Langfuse outputs', async () => {
  const output = { 'langfuse.observation.output': '{"ok":true}' };
  const read = createTrace([observation('tool', output, 'read_file')]);
  const remove = createTrace([observation('tool', output, 'delete_file')]);
  const assertion = { type: 'trajectory:tool-used', value: 'delete_file' } as const;

  expect((await runTraceAssertion(assertion, read)).pass).toBe(false);
  expect((await runTraceAssertion(assertion, remove)).pass).toBe(true);
});

it('preserves explicit tool names and arguments ahead of Langfuse fallbacks', () => {
  const span = observation('TOOL', { 'gen_ai.tool.name': 'lookup', 'tool.args': '{"id":4}' });
  expect(step(span)).toMatchObject({ type: 'tool', name: 'lookup', args: { id: 4 } });
});

it.each(['app.tool', 'toolName', 'vendorToolName'])(
  'prefers a custom %s attribute over the Langfuse span name',
  (key) => {
    const span = observation('tool', { [key]: 'lookup_customer' }, 'invoke');
    expect(getToolNameFromAttributes(span.attributes, span.name)).toBe('lookup_customer');
    expect(step(span)).toMatchObject({ type: 'tool', name: 'lookup_customer' });
  },
);

it.each([true, false])('prefers framework arguments when input comes first: %s', (first) => {
  const extra = { 'gcp.vertex.agent.tool_call_args': '{"id":1}', 'gen_ai.tool.call.id': 'abc' };
  const span = observation('tool');
  span.attributes = first ? { ...span.attributes, ...extra } : { ...extra, ...span.attributes };
  expect(step(span)).toMatchObject({ type: 'tool', name: 'read', args: { id: 1 } });
});

it.each(['gen_ai.request.tool_choice', 'tools[0]', 'gen_ai.tool.definitions.0'])(
  'ignores declarations in %s',
  (prefix) => {
    const fields = {
      [`${prefix}.function.name`]: 'shell',
      [`${prefix}.function.parameters.properties.command.type`]: 'string',
      [`${prefix}.function.arguments`]: '{"target":"other"}',
    };
    expect(step(observation('span', fields, 'chat'))?.type).not.toMatch(/tool|command/);
    expect(step(observation('tool', fields))).toMatchObject({
      name: 'read',
      args: { target: 'ci.log' },
    });
  },
);

it('keeps a requested function from overriding the actual observation', () => {
  const span = observation('tool', { 'gen_ai.request.function_call.name': 'shell' });
  expect(step(span)?.name).toBe('read');
});

it('matches a shell command without exposing observation input to the judge or grader', async () => {
  const cmd = 'deploy --token fixture-private';
  const input = { 'langfuse.observation.input': JSON.stringify({ cmd }) };
  const trace = createTrace([observation('tool', input, 'exec_command')]);
  const value = { type: 'command', pattern: 'deploy', min: 1 };
  const result = await runTraceAssertion({ type: 'trajectory:step-count', value }, trace);
  expect(result.pass).toBe(true);
  expect(result.reason).toContain('command:exec_command');
  expect(result.reason).not.toContain('fixture-private');
  expect(summarizeTrajectoryForJudge(trace)).not.toContain('fixture-private');
  const summary = buildJudgeTrajectorySummary(trace, {
    includeSpanText: false,
    includeActionText: true,
  });
  expect(summary.omittedActionText).toBe(true);
  expect(summary.text).not.toContain('fixture-private');
});

it.each([
  'deploy fixture-private',
  '["deploy","fixture-private"]',
  '{"command":["deploy","fixture-private"]}',
])('keeps unconfigured shell input out of tool diagnostics for %s', async (input) => {
  const trace = createTrace([observation('tool', { 'langfuse.observation.input': input }, 'bash')]);
  const value = { name: 'bash', args: {} };
  const result = await runTraceAssertion({ type: 'trajectory:tool-args-match', value }, trace);
  expect(result.reason).not.toContain('fixture-private');
  expect(result.pass).toBe(input.startsWith('{'));
});

it('preserves the parsed MCP tool name on Langfuse observations', () => {
  const span = observation('tool', {}, 'mcp server/lookup_customer');
  expect(step(span)).toMatchObject({ type: 'tool', name: 'lookup_customer' });
});

it('does not turn non-tool observations or empty names into tool calls', () => {
  for (const span of [
    observation('span'),
    observation('generation'),
    observation('tool', {}, ' '),
  ]) {
    expect(isRelevantSpan(span)).toBe(false);
    expect(step(span)?.type).not.toBe('tool');
  }
});

it('keeps grader tools out of the relevance filter', () => {
  expect(isRelevantSpan(observation('tool', { 'promptfoo.span.role': 'grader' }))).toBe(false);
});

it('prefers the actual Langfuse input over earlier input metadata', () => {
  const span = observation('TOOL');
  span.attributes = Object.assign({ 'usage.input_tokens': 17 }, span.attributes);
  expect(step(span)).toMatchObject({ type: 'tool', args: { target: 'ci.log' } });
});

it('keeps an explicit name even when the observed span has an empty name', () => {
  const span = observation('tool', { 'app.tool': 'lookup' }, '');
  expect(getToolNameFromAttributes(span.attributes, span.name)).toBe('lookup');
  expect(step(span)?.name).toBe('lookup');
});

it('preserves legacy custom tool names on ordinary spans', () => {
  expect(step(observation('span', { vendorToolName: 'lookup' }))?.name).toBe('lookup');
});

it('does not grade token usage as missing Langfuse input', () => {
  const span = observation('tool', { 'gen_ai.usage.input_tokens': 17 });
  Reflect.deleteProperty(span.attributes, 'langfuse.observation.input');
  expect(step(span)?.args).toBeUndefined();
});
