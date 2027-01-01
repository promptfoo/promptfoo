import { expect, it } from 'vitest';
import { extractTrajectorySteps } from '../../src/assertions/trajectoryUtils';
import { isRelevantSpan } from '../../src/tracing/spanFilter';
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
      ['gen_ai.tool.name', 'gen_ai.tool.args', 'gen_ai.tool.arguments', 'gen_ai.tool.input'],
      ['gen_ai.tool.call.args', 'gen_ai.tool.call.arguments'],
    ].flat(),
    ['agent.tool_name', 'agent.tool.args'],
    ['agent.toolName', 'agent.tool.arguments'],
    ['agent.tool', 'agent.tool.input'],
    ['codex.mcp.tool', 'codex.mcp.args', 'codex.mcp.arguments', 'codex.mcp.input'],
  ];
  for (const [tool, ...keys] of families) {
    expect(isRelevantSpan({ attributes: { [tool]: 'lookup' } }), tool).toBe(true);
    for (const arg of keys) {
      const name = 'operation';
      const trace = createTrace([{ name, attributes: { [tool]: 'lookup', [arg]: '{"book":7}' } }]);
      const expected = [{ name: 'lookup', type: 'tool', args: { book: 7 } }];
      expect(extractTrajectorySteps(trace), tool + ' with ' + arg).toMatchObject(expected);
    }
  }
});

it('prefers a usable generic tool name, then a vendor name, excluding unknown keys from tool relevance', () => {
  const attributes = { 'tool.name': ' ', 'function.name': 42, 'ai.toolCall.name': 'fallback' };
  const trace = createTrace([
    { name: 'call', attributes: { 'tool.name': ' books ', 'ai.toolCall.name': 'ignored' } },
    { name: 'call', attributes },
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
