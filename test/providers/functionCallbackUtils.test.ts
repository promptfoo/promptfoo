import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { FunctionCallbackHandler } from '../../src/providers/functionCallbackUtils';
import { MCPClient } from '../../src/providers/mcp/client';
import { createDeferred } from '../util/utils';

import type { MCPToolResult, McpToolCallEntry } from '../../src/providers/mcp/types';

afterEach(() => {
  vi.restoreAllMocks();
});

function setup() {
  const client = new MCPClient({ server: { command: 'fixture' } });
  onTestFinished(() => client.cleanup());
  vi.spyOn(client, 'getAllTools').mockReturnValue(
    ['first', 'second'].map((name) => ({ name, description: name, inputSchema: {} })),
  );
  const call = vi.spyOn(client, 'callTool');
  const toolCalls: McpToolCallEntry[] = [];
  const handler = new FunctionCallbackHandler(client);
  const invoke = (args: string) =>
    handler.processCall({ id: 'one', name: 'first', arguments: args }, undefined, undefined, {
      toolCalls,
    });
  return { call, handler, toolCalls, invoke };
}

it.each([false, true])('retains parsed null arguments when the tool fails=%s', async (fails) => {
  const { call, toolCalls, invoke } = setup();
  if (fails) {
    call.mockRejectedValueOnce(new Error('Fixture tool failure'));
  } else {
    call.mockResolvedValueOnce({ content: 'Fixture result' });
  }
  const result = await invoke('null');
  expect(call).toHaveBeenCalledWith('first', null);
  expect(result.output).toContain(fails ? 'Fixture tool failure' : 'Fixture result');
  expect(toolCalls).toEqual([
    {
      id: 'one',
      name: 'first',
      input: null,
      output: fails ? 'MCP tool call failed' : 'Fixture result',
      is_error: fails,
    },
  ]);
});

it('sanitizes structured result blocks before serializing the metadata', async () => {
  const { call, toolCalls, invoke } = setup();
  const content = [{ json: { apiKey: 'fixture-key' } }, { text: 'public' }];
  call.mockResolvedValueOnce({ content: JSON.stringify(content), raw: { content } });
  const result = await invoke('{}');
  expect(result.output).toContain('fixture-key');
  expect(toolCalls[0].output).toBe('{"apiKey":"[REDACTED]"}\npublic');
});

it('does not persist the transport diagnostic', async () => {
  const { call, toolCalls, invoke } = setup();
  call.mockResolvedValueOnce({ content: '', error: 'fixture transport diagnostic' });
  const result = await invoke('{}');
  expect(result.output).toContain('fixture transport diagnostic');
  expect(toolCalls[0]).toMatchObject({ is_error: true, output: 'MCP tool call failed' });
  expect(JSON.stringify(toolCalls)).not.toContain('fixture transport diagnostic');
});

it('does not dispatch malformed arguments or quote them in results', async () => {
  const { call, toolCalls, invoke } = setup();
  const result = await invoke('invalid-fixture-input');
  expect(call).not.toHaveBeenCalled();
  expect(result.output).toBe('MCP Tool Error (first): Invalid JSON in MCP tool arguments');
  expect(JSON.stringify([result, toolCalls])).not.toContain('invalid-fixture-input');
  expect(toolCalls).toEqual([
    expect.objectContaining({ name: 'first', input: undefined, is_error: true }),
  ]);
});

it('records concurrent tool calls in the order the model requested them', async () => {
  const { call, handler, toolCalls } = setup();
  const first = createDeferred<MCPToolResult>();
  call.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ content: 'second' });
  const requests = ['first', 'second'].map((name) => ({
    id: name,
    type: 'function',
    function: { name, arguments: '{}' },
  }));
  const pending = handler.processCalls(requests, undefined, undefined, { toolCalls });
  expect(call.mock.calls.map(([name]) => name)).toEqual(['first', 'second']);
  first.resolve({ content: 'first' });
  await pending;
  expect(toolCalls.map((entry) => entry.output)).toEqual(['first', 'second']);
});
