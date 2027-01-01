import { expect, it } from 'vitest';
import { formatTraceSummary } from '../../../src/redteam/providers/traceFormatting';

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
