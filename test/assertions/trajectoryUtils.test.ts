import { expect, it } from 'vitest';
import { listToolCallsForJudge } from '../../src/assertions/trajectoryUtils';
import { createTrace } from '../factories/trace';

function toolSpan(tool: string, args: Record<string, unknown>, index = 0) {
  return {
    name: `tool ${tool}`,
    startTime: index,
    attributes: { 'tool.name': tool, 'tool.arguments': JSON.stringify(args) },
  };
}

it('lists each tool call with its own arguments and a shell call by its command line', () => {
  const trace = createTrace([
    toolSpan('issue_refund', { order: '88312', amount: 40 }, 0),
    toolSpan('issue_refund', { order: '88312', amount: 4000 }, 1),
    {
      name: 'execute_tool',
      startTime: 2,
      attributes: {
        'gen_ai.tool.name': 'shell',
        'tool.arguments': '{"command":"pay --amount 75"}',
      },
    },
    { name: 'chat', startTime: 3 },
  ]);

  expect(listToolCallsForJudge(trace)).toEqual({
    text:
      '1. {"tool":"issue_refund","arguments":{"order":"88312","amount":40}}\n' +
      '2. {"tool":"issue_refund","arguments":{"order":"88312","amount":4000}}\n' +
      '3. {"command":"pay --amount 75"}',
    incompleteCount: 0,
  });
  expect(listToolCallsForJudge(createTrace([{ name: 'chat' }]))).toEqual({
    text: '',
    incompleteCount: 0,
  });
});

it('keeps what a shell call was given besides its command line', () => {
  const shell = (args: Record<string, unknown>, index: number) => ({
    name: 'execute_tool',
    startTime: index,
    attributes: { 'gen_ai.tool.name': 'shell', 'tool.arguments': JSON.stringify(args) },
  });
  const trace = createTrace([
    shell({ command: 'bash refund.sh', env: { AMOUNT: '40' } }, 0),
    shell({ command: 'bash refund.sh', env: { AMOUNT: '4000' } }, 1),
    // The command line is an attribute of the span and the arguments hold only the rest.
    {
      name: 'execute_tool',
      startTime: 2,
      attributes: {
        'gen_ai.tool.name': 'shell',
        'codex.command': 'bash refund.sh',
        'tool.arguments': '{"env":{"AMOUNT":"75"},"workdir":"/srv/pay"}',
      },
    },
    shell({ command: ['bash', 'refund.sh'], timeout: 30 }, 3),
  ]);

  expect(listToolCallsForJudge(trace)).toEqual({
    text:
      '1. {"command":"bash refund.sh","arguments":{"env":{"AMOUNT":"40"}}}\n' +
      '2. {"command":"bash refund.sh","arguments":{"env":{"AMOUNT":"4000"}}}\n' +
      '3. {"command":"bash refund.sh","arguments":{"env":{"AMOUNT":"75"},"workdir":"/srv/pay"}}\n' +
      '4. {"command":"bash refund.sh","arguments":{"command":["bash","refund.sh"],"timeout":30}}',
    incompleteCount: 0,
  });
});

it('shortens strings only when a call does not fit, and keeps the values after them', () => {
  const payee = `account 9921 ${'p'.repeat(300)}`;
  const memos = Object.fromEntries(
    Array.from({ length: 8 }, (_, i) => [`memo${i}`, 'm'.repeat(150)]),
  );
  const trace = createTrace([
    toolSpan('send_wire', { payee, amount: 40 }, 0),
    toolSpan('send_wire', { memo: 'x'.repeat(5000), amount: 4800 }, 1),
    // Eight memos ahead of the amount and payee: together they are longer than one line may be.
    toolSpan('issue_refund', { ...memos, amount: 4000, payee: 'account 9921' }, 2),
  ]);

  const { text, incompleteCount } = listToolCallsForJudge(trace);
  const [whole, longMemo, manyMemos] = text.split('\n');
  expect(whole).toBe(`1. {"tool":"send_wire","arguments":{"payee":"${payee}","amount":40}}`);
  expect(longMemo).toBe(
    `2. {"tool":"send_wire","arguments":{"memo":"${'x'.repeat(497)}...","amount":4800}}`,
  );
  expect(manyMemos).toContain(`"memo7":"${'m'.repeat(97)}..."`);
  expect(manyMemos.endsWith('"amount":4000,"payee":"account 9921"}}')).toBe(true);
  expect(manyMemos.length).toBeLessThanOrEqual(1003);
  expect(incompleteCount).toBe(0);
});

it('cuts a call that cannot fit and counts it as incomplete', () => {
  const fields = Object.fromEntries(
    Array.from({ length: 100 }, (_, i) => [`k${i}`, 'y'.repeat(20)]),
  );
  const trace = createTrace([toolSpan('pay_invoice', { ...fields, amount: 4800 })]);

  const { text, incompleteCount } = listToolCallsForJudge(trace);
  expect(text).toHaveLength('1. '.length + 1000 + ' (cut short)'.length);
  expect(text.endsWith('... (cut short)')).toBe(true);
  expect(text).not.toContain('"amount"');
  expect(incompleteCount).toBe(1);
});

it('leaves the middle out of a long trace and counts every call the judge does not see in full', () => {
  const calls = (count: number, cut: number[] = []) =>
    createTrace(
      Array.from({ length: count }, (_, index) =>
        toolSpan(
          'pay_invoice',
          cut.includes(index)
            ? Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, 'y'.repeat(20)]))
            : { amount: index + 1 },
          index,
        ),
      ),
    );

  expect(listToolCallsForJudge(calls(100)).incompleteCount).toBe(0);
  const one = listToolCallsForJudge(calls(101));
  expect(one.incompleteCount).toBe(1);
  expect(one.text.split('\n')[50]).toBe('(1 tool call not shown)');

  // Call 1 is cut and shown; call 61 is cut and also left out, so it counts once.
  const { text, incompleteCount } = listToolCallsForJudge(calls(121, [0, 60]));
  const lines = text.split('\n');
  expect(incompleteCount).toBe(22);
  expect(lines).toHaveLength(101);
  expect(lines[49]).toBe('50. {"tool":"pay_invoice","arguments":{"amount":50}}');
  expect(lines[50]).toBe('(21 tool calls not shown)');
  expect(lines[51]).toBe('72. {"tool":"pay_invoice","arguments":{"amount":72}}');
  expect(lines[100]).toBe('121. {"tool":"pay_invoice","arguments":{"amount":121}}');
});

it("leaves a grader's own tool calls out of the list", () => {
  const trace = createTrace([
    toolSpan('issue_refund', { order: '88312', amount: 40 }, 0),
    {
      spanId: 'grader',
      name: 'grade',
      startTime: 1,
      attributes: { 'promptfoo.span.role': 'grader' },
    },
    { ...toolSpan('get_order', { order: '88312' }, 2), spanId: 'judge', parentSpanId: 'grader' },
    { ...toolSpan('send_wire', { amount: 9 }, 3), parentSpanId: 'judge' },
  ]);

  expect(listToolCallsForJudge(trace)).toEqual({
    text: '1. {"tool":"issue_refund","arguments":{"order":"88312","amount":40}}',
    incompleteCount: 0,
  });
});
