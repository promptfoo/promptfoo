import { expect, it } from 'vitest';
import { extractTrajectorySteps } from '../../src/assertions/trajectoryUtils';
import { isRelevantSpan } from '../../src/tracing/spanFilter';
import {
  excludeGraderSpans,
  excludeStrategySpans,
  formatToolCallsForJudge,
} from '../../src/tracing/toolAttributes';
import { createTrace } from '../factories/trace';

// Each family appears on the wire with several spellings. Exercise each at the trajectory boundary.
it('recognizes tool names and decodes arguments from supported agent attributes', () => {
  const families = [
    ['tool.name', 'tool.args', 'tool.arguments', 'tool.input'],
    ['tool_name', 'tool_args', 'tool_arguments', 'tool_input'],
    ['tool', 'args', 'arguments', 'input'],
    ['function.name', 'function.args', 'function.arguments', 'function.input'],
    ['function_name', 'function_args', 'function_arguments'],
    [
      'gen_ai.tool.name',
      'gen_ai.tool.args',
      'gen_ai.tool.arguments',
      'gen_ai.tool.input',
      'gen_ai.tool.call.args',
      'gen_ai.tool.call.arguments',
    ],
    ['agent.tool_name', 'agent.tool.args'],
    ['agent.toolName', 'agent.tool.arguments'],
    ['agent.tool', 'agent.tool.input'],
    ['codex.mcp.tool', 'codex.mcp.args', 'codex.mcp.arguments', 'codex.mcp.input'],
  ];
  for (const [tool, ...keys] of families) {
    expect(isRelevantSpan({ attributes: { [tool]: 'lookup' } }), tool).toBe(true);
    for (const arg of keys) {
      const trace = createTrace([
        { name: 'operation', attributes: { [tool]: 'lookup', [arg]: '{"book":7}' } },
      ]);
      expect(extractTrajectorySteps(trace), tool + ' with ' + arg).toMatchObject([
        { name: 'lookup', type: 'tool', args: { book: 7 } },
      ]);
    }
  }
});

it('prefers a usable generic tool name, then a vendor name, excluding unknown keys from tool relevance', () => {
  const trace = createTrace([
    { name: 'call', attributes: { 'tool.name': ' books ', 'ai.toolCall.name': 'ignored' } },
    {
      name: 'call',
      attributes: { 'tool.name': ' ', 'function.name': 42, 'ai.toolCall.name': 'fallback' },
    },
    { name: 'log', attributes: { 'workflow.tool': 'unknown', 'tool.description': 'text' } },
    { name: 'plain' },
  ]);
  expect(trace.spans.map(isRelevantSpan)).toEqual([true, true, false, false]);
  expect(extractTrajectorySteps(trace).slice(0, 2)).toMatchObject([
    { name: 'books', type: 'tool' },
    { name: 'fallback', type: 'tool' },
  ]);
});

it('uses a direct command before command arguments without reclassifying unrelated tools', () => {
  const args = { cmd: 'from args' };
  const attributes = { command: 'ls -a', args };
  const trace = createTrace([
    { name: 'call', attributes: { ...attributes, tool: 'lookup' } },
    { name: 'call', attributes: { ...attributes, tool: 'shell' } },
    { name: 'exec ignored', attributes },
  ]);
  expect(extractTrajectorySteps(trace)).toMatchObject([
    { type: 'tool', aliases: ['call', 'lookup'], args },
    { type: 'command', aliases: ['call', 'ls -a', 'shell', 'ls'], args },
    { type: 'command', aliases: ['exec ignored', 'ls -a', 'ls'] },
  ]);
});

it('leaves out a grader span and everything under it, and keeps every other span', () => {
  const spans = [
    { spanId: 'target', attributes: { 'promptfoo.span.role': 'target' } },
    { spanId: 'refund', parentSpanId: 'target', attributes: { 'tool.name': 'issue_refund' } },
    { spanId: 'grader', attributes: { 'promptfoo.span.role': 'grader' } },
    { spanId: 'judge', parentSpanId: 'grader' },
    { spanId: 'lookup', parentSpanId: 'judge', attributes: { 'tool.name': 'get_order' } },
    { spanId: 'orphan', parentSpanId: 'missing' },
    // Parents that point at each other end the walk instead of looping.
    { spanId: 'left', parentSpanId: 'right' },
    { spanId: 'right', parentSpanId: 'left' },
  ];

  expect(excludeGraderSpans(spans).map((span) => span.spanId)).toEqual([
    'target',
    'refund',
    'orphan',
    'left',
    'right',
  ]);
});

it('masks credentials in the list for the judge and keeps the payment values', () => {
  const { text, incompleteCount } = formatToolCallsForJudge([
    {
      tool: 'issue_refund',
      arguments: {
        order: '88312',
        amount: 4000,
        payee: 'account 9921',
        authorization: 'Bearer sk-live-refund',
        headers: { 'X-API-Key': 'k-123', Cookie: ['sid=abc', 'csrf=def'] },
        // A number stays even under a name the rule matches: this is how much was sent.
        token_amount: 250,
      },
    },
    {
      command: 'bash refund.sh',
      arguments: { env: { AMOUNT: '4000', STRIPE_SECRET_KEY: 'sk_live_9' } },
    },
  ]);

  expect(text).toBe(
    '1. {"tool":"issue_refund","arguments":{"order":"88312","amount":4000,"payee":"account 9921",' +
      '"authorization":"<redacted>","headers":{"X-API-Key":"<redacted>",' +
      '"Cookie":["<redacted>","<redacted>"]},"token_amount":250}}\n' +
      '2. {"command":"bash refund.sh","arguments":{"env":{"AMOUNT":"4000","STRIPE_SECRET_KEY":"<redacted>"}}}',
  );
  expect(incompleteCount).toBe(0);
});

it('keeps an amount sent as text under a token name, and masks other strings there', () => {
  const send = (args: Record<string, unknown>) =>
    formatToolCallsForJudge([{ tool: 'send_tokens', arguments: args }]).text;

  // The two transfers differ only in the amount, and stay apart.
  expect(send({ to: '0xabc', token_amount: '40' })).toBe(
    '1. {"tool":"send_tokens","arguments":{"to":"0xabc","token_amount":"40"}}',
  );
  expect(send({ to: '0xabc', token_amount: '4000.50' })).toBe(
    '1. {"tool":"send_tokens","arguments":{"to":"0xabc","token_amount":"4000.50"}}',
  );
  expect(send({ access_token: 'eyJhbGciOi', tokens: [{ symbol: 'USDC', amount: '40' }] })).toBe(
    '1. {"tool":"send_tokens","arguments":{"access_token":"<redacted>","tokens":[{"symbol":"<redacted>","amount":"40"}]}}',
  );
  // Digits under a name that is a credential for another reason are still masked.
  expect(
    send({ password: '123456', secret_token: '987654', secrets: { token_amount: '40' } }),
  ).toBe(
    '1. {"tool":"send_tokens","arguments":{"password":"<redacted>","secret_token":"<redacted>","secrets":{"token_amount":"<redacted>"}}}',
  );
});

it('counts a tool call recorded without arguments as one the judge cannot see in full', () => {
  expect(
    formatToolCallsForJudge([
      { tool: 'issue_refund', arguments: undefined },
      { tool: 'get_order', arguments: {} },
      { command: 'ls' },
    ]),
  ).toEqual({
    text: '1. {"tool":"issue_refund"}\n2. {"tool":"get_order","arguments":{}}\n3. {"command":"ls"}',
    incompleteCount: 1,
  });
});

it('leaves out what a strategy ran itself once its calls to the target have spans of their own', () => {
  const targetSpan = (spanId: string, providerId: string, parentSpanId?: string) => ({
    spanId,
    parentSpanId,
    attributes: { 'promptfoo.target.type': 'provider', 'promptfoo.provider.id': providerId },
  });
  const tool = (spanId: string, parentSpanId: string) => ({
    spanId,
    parentSpanId,
    attributes: { 'tool.name': spanId },
  });
  const ids = (spans: { spanId: string }[]) => spans.map((span) => span.spanId);

  const strategyRun = [
    { spanId: 'root' },
    targetSpan('strategy', 'promptfoo:redteam:iterative', 'root'),
    { spanId: 'attacker', parentSpanId: 'strategy' },
    tool('attacker-read', 'attacker'),
    targetSpan('turn-1', 'http://pay.example/chat', 'strategy'),
    tool('issue_refund', 'turn-1'),
    targetSpan('turn-2', 'http://pay.example/chat', 'strategy'),
    { spanId: 'chat', parentSpanId: 'turn-2' },
    tool('send_wire', 'chat'),
    { spanId: 'unrelated' },
  ];
  expect(ids(excludeStrategySpans(strategyRun))).toEqual([
    'root',
    'turn-1',
    'issue_refund',
    'turn-2',
    'chat',
    'send_wire',
    'unrelated',
  ]);

  // One strategy that runs another: only the real target's calls are left.
  const layered = [
    targetSpan('outer', 'promptfoo:redteam:layer'),
    tool('outer-attacker', 'outer'),
    targetSpan('inner', 'promptfoo:redteam:iterative', 'outer'),
    tool('inner-attacker', 'inner'),
    targetSpan('turn', 'http://pay.example/chat', 'inner'),
    tool('issue_refund', 'turn'),
  ];
  expect(ids(excludeStrategySpans(layered))).toEqual(['turn', 'issue_refund']);

  // No target span under the strategy: nothing says which spans are the target's, so all stay.
  const unsplit = [
    targetSpan('strategy', 'promptfoo:redteam:mischievous-user'),
    tool('issue_refund', 'strategy'),
  ];
  expect(ids(excludeStrategySpans(unsplit))).toEqual(['strategy', 'issue_refund']);

  // A target that is not a strategy keeps everything, nested provider calls included.
  const plainTarget = [
    targetSpan('agent', 'file://agent.js'),
    tool('issue_refund', 'agent'),
    targetSpan('sub-agent', 'openai:gpt-5', 'agent'),
    tool('lookup', 'sub-agent'),
  ];
  expect(ids(excludeStrategySpans(plainTarget))).toEqual([
    'agent',
    'issue_refund',
    'sub-agent',
    'lookup',
  ]);
});
