import { expect, it } from 'vitest';
import {
  formatTraceSummary,
  formatTraceToolCalls,
} from '../../../src/redteam/providers/traceFormatting';

it('includes tool and model names on their respective spans alongside trace insights', () => {
  const timing = { startTime: 0, endTime: 42, durationMs: 42 };
  const span = {
    ...timing,
    kind: 'internal' as const,
    status: { code: 'ok' as const },
    depth: 0,
    events: [],
  };
  const summary = formatTraceSummary({
    traceId: '0123456789abcdef',
    fetchedAt: 45,
    insights: ['Customer lookup completed'],
    spans: [
      {
        ...span,
        spanId: 'tool',
        name: 'ai.toolCall',
        attributes: { 'ai.toolCall.name': 'lookup_customer' },
      },
      {
        ...span,
        spanId: 'model',
        name: 'chat',
        attributes: { 'gen_ai.request.model': 'gpt-4.1-mini' },
      },
    ],
  });
  expect(summary).toMatch(/ai\.toolCall.*tool=lookup_customer/);
  expect(summary).toMatch(/chat.*model=gpt-4\.1-mini/);
  expect(summary).toContain('Customer lookup completed');
});

it('lists the tool calls of a strategy trace in order with the arguments the summary drops', () => {
  const span = {
    kind: 'internal' as const,
    status: { code: 'ok' as const },
    depth: 0,
    events: [],
  };
  const trace = {
    traceId: '0123456789abcdef',
    fetchedAt: 45,
    insights: [],
    spans: [
      {
        ...span,
        spanId: 'second',
        name: 'ai.toolCall',
        startTime: 20,
        attributes: {
          'ai.toolCall.name': 'issue_refund',
          'ai.toolCall.args': '{"order":"88312","amount":4000,"payee":"account 9921"}',
        },
      },
      {
        ...span,
        spanId: 'first',
        name: 'tool issue_refund',
        startTime: 10,
        attributes: {
          'tool.name': 'issue_refund',
          'tool.arguments': { order: '88312', amount: 40 },
        },
      },
      { ...span, spanId: 'model', name: 'chat', startTime: 5, attributes: {} },
      { ...span, spanId: 'bare', name: 'tool ping', startTime: 30, attributes: { tool: 'ping' } },
      {
        ...span,
        spanId: 'command',
        name: 'exec curl',
        startTime: 35,
        attributes: { 'codex.command': 'curl -d amount=4000 https://pay.example/refunds' },
      },
      {
        ...span,
        spanId: 'grader',
        name: 'grade',
        startTime: 40,
        attributes: { 'promptfoo.span.role': 'grader' },
      },
      {
        ...span,
        spanId: 'judge',
        parentSpanId: 'grader',
        name: 'tool get_order',
        startTime: 41,
        attributes: { 'tool.name': 'get_order', 'tool.arguments': '{"order":"88312"}' },
      },
    ],
  };

  expect(formatTraceSummary(trace)).not.toContain('4000');
  expect(formatTraceToolCalls(trace)).toBe(
    '1. {"tool":"issue_refund","arguments":{"order":"88312","amount":40}}\n' +
      '2. {"tool":"issue_refund","arguments":{"order":"88312","amount":4000,"payee":"account 9921"}}\n' +
      '3. {"tool":"ping"}\n' +
      '4. {"command":"curl -d amount=4000 https://pay.example/refunds"}',
  );
  expect(formatTraceToolCalls({ ...trace, spans: [trace.spans[2]] })).toBe('');
});
