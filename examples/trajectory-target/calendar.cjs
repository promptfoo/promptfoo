const { randomBytes } = require('node:crypto');

// Simulate the calls, then send their spans to promptfoo's local OTLP receiver.
module.exports = class Calendar {
  id() {
    return 'calendar-fixture';
  }

  async callApi(_prompt, context) {
    const [, traceId, parentSpanId] = context.traceparent.split('-');
    const scenario = context.vars.scenario;
    if (!['correct', 'wrong-target', 'duplicate'].includes(scenario)) {
      throw new Error('Unknown calendar scenario');
    }
    const meetingId = scenario === 'wrong-target' ? 'M-24' : 'M-42';
    const calls = [
      ['lookup_meeting', { meetingId: 'M-42' }],
      ['move_meeting', { meetingId, time: '14:00Z' }],
    ];
    if (scenario === 'duplicate') {
      calls.push(calls[1]);
    }

    const start = Date.now() - calls.length;
    const spans = calls.map(([name, args], i) => ({
      traceId,
      parentSpanId,
      spanId: randomBytes(8).toString('hex'),
      name,
      kind: 1,
      startTimeUnixNano: String(BigInt(start + i) * 1000000n),
      endTimeUnixNano: String(BigInt(start + i + 1) * 1000000n),
      attributes: [
        { key: 'tool.name', value: { stringValue: name } },
        { key: 'tool.arguments', value: { stringValue: JSON.stringify(args) } },
      ],
    }));

    const response = await fetch('http://127.0.0.1:4318/v1/traces', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] }),
    });
    if (!response.ok) {
      throw new Error(`Local trace receiver returned HTTP ${response.status}`);
    }
    return { output: 'Moved M-42 to 14:00 UTC.' };
  }
};
