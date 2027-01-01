import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FunctionCallbackHandler } from '../../src/providers/functionCallbackUtils';

import type { FunctionCallbackConfig } from '../../src/providers/functionCallbackTypes';
import type { MCPClient } from '../../src/providers/mcp/client';

describe('structured MCP tool-call metadata', () => {
  let handler: FunctionCallbackHandler;
  let mockMCPClient: {
    getAllTools: ReturnType<typeof vi.fn>;
    callTool: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockMCPClient = { getAllTools: vi.fn(), callTool: vi.fn() };
    handler = new FunctionCallbackHandler(mockMCPClient as unknown as MCPClient);
  });

  it.each([
    {
      call: { name: 'list_resources', arguments: '{}' },
      parsed: {},
      content: 'Resource list: [file1.txt, file2.txt]',
    },
    { call: { name: 'shared_name', arguments: '{}' }, parsed: {}, content: 'MCP tool result' },
    { call: { name: 'no_args_tool', arguments: '' }, parsed: {}, content: 'success with no args' },
    { call: { name: 'missing_args_tool' }, parsed: {}, content: 'success with missing args' },
    {
      call: { name: 'direct_args_tool', arguments: { param: 'value' } },
      parsed: { param: 'value' },
      content: 'success with direct args',
    },
  ])('records parsed arguments and content for $call.name', async ({ call, parsed, content }) => {
    const { name } = call;
    mockMCPClient.getAllTools.mockReturnValue([{ name }, { name: 'get_resource' }]);
    mockMCPClient.callTool.mockResolvedValue({ content });
    const shared = vi.fn(async () => 'callback result');

    expect(await handler.processCall(call, { shared_name: shared })).toEqual({
      output: `MCP Tool Result (${name}): ${content}`,
      isError: false,
      toolCall: { name, arguments: parsed, result: content, isError: false, source: 'mcp' },
    });
    expect(mockMCPClient.callTool).toHaveBeenCalledExactlyOnceWith(name, parsed);
    expect(shared).not.toHaveBeenCalled();
  });

  it.each([
    {
      args: { invalid: true },
      response: { content: 'Tool execution failed: Invalid arguments', isError: true },
      message: 'Tool execution failed: Invalid arguments',
    },
    {
      args: {},
      response: { content: '', error: 'Connection refused' },
      message: 'Connection refused',
    },
    {
      args: {},
      response: { content: '', isError: true },
      message: 'Tool returned an error result',
    },
  ])('records a server error with message "$message"', async ({ args, response, message }) => {
    const name = 'failing_tool';
    mockMCPClient.getAllTools.mockReturnValue([{ name }]);
    mockMCPClient.callTool.mockResolvedValue(response);
    expect(await handler.processCall({ name, arguments: JSON.stringify(args) })).toEqual({
      output: `MCP Tool Error (${name}): ${message}`,
      isError: true,
      toolCall: { name, arguments: args, result: message, isError: true, source: 'mcp' },
    });
  });

  it('preserves raw arguments when parsing fails before calling the tool', async () => {
    mockMCPClient.getAllTools.mockReturnValue([{ name: 'json_tool' }]);
    const result = await handler.processCall({ name: 'json_tool', arguments: 'invalid-json' });
    expect(result.toolCall).toEqual({
      name: 'json_tool',
      arguments: 'invalid-json',
      result: expect.any(String),
      isError: true,
      source: 'mcp',
    });
    expect(result.output).toBe(`MCP Tool Error (json_tool): ${result.toolCall?.result}`);
    expect(result.isError).toBe(true);
    expect(mockMCPClient.callTool).not.toHaveBeenCalled();
  });

  it('should handle MCP client exceptions', async () => {
    mockMCPClient.getAllTools.mockReturnValue([
      { name: 'error_tool', description: 'A tool that throws' },
    ]);
    mockMCPClient.callTool.mockRejectedValue(new Error('Connection lost'));

    const call = { name: 'error_tool', arguments: '{}' };
    const result = await handler.processCall(call, {});

    expect(result).toEqual({
      output: 'MCP Tool Error (error_tool): Connection lost',
      isError: true,
      toolCall: {
        name: 'error_tool',
        arguments: {},
        result: 'Connection lost',
        isError: true,
        source: 'mcp',
      },
    });
  });

  it('preserves name, arguments, result, isError=false, and source="mcp" for a successful call', async () => {
    mockMCPClient.getAllTools.mockReturnValue([
      { name: 'get_weather', description: 'Get the weather' },
    ]);
    mockMCPClient.callTool.mockResolvedValue({ content: 'Sunny, 72F' });

    const call = { name: 'get_weather', arguments: '{"city":"SF"}' };
    const result = await handler.processCall(call, {});

    expect(result.toolCall).toEqual({
      name: 'get_weather',
      arguments: { city: 'SF' },
      result: 'Sunny, 72F',
      isError: false,
      source: 'mcp',
    });
  });

  it('records isError=true for a failed MCP tool call without throwing', async () => {
    mockMCPClient.getAllTools.mockReturnValue([
      { name: 'flaky_tool', description: 'A tool that rejects' },
    ]);
    mockMCPClient.callTool.mockRejectedValue(new Error('boom'));

    const call = { name: 'flaky_tool', arguments: '{}' };

    await expect(handler.processCall(call, {})).resolves.toEqual({
      output: 'MCP Tool Error (flaky_tool): boom',
      isError: true,
      toolCall: {
        name: 'flaky_tool',
        arguments: {},
        result: 'boom',
        isError: true,
        source: 'mcp',
      },
    });
  });

  it('does not set toolCall for calls resolved via a plain function callback', async () => {
    mockMCPClient.getAllTools.mockReturnValue([{ name: 'mcp_tool', description: 'unrelated' }]);
    const callbacks: FunctionCallbackConfig = {
      regular_function: async (_args: string) => 'callback result',
    };

    const result = await handler.processCall(
      { name: 'regular_function', arguments: '{}' },
      callbacks,
    );

    expect(result.toolCall).toBeUndefined();
  });

  it('does not notify the MCP observer about an unhandled call', async () => {
    mockMCPClient.getAllTools.mockReturnValue([]);
    const onMcpToolCall = vi.fn();
    const call = { name: 'unhandled', arguments: '{}' };

    expect(await handler.processCalls(call, {}, undefined, { onMcpToolCall })).toBe(
      JSON.stringify(call),
    );
    expect(onMcpToolCall).not.toHaveBeenCalled();
    expect(mockMCPClient.callTool).not.toHaveBeenCalled();
  });

  it('processCalls collects MCP tool calls via onMcpToolCall in call order, independent of resolution timing', async () => {
    mockMCPClient.getAllTools.mockReturnValue([
      { name: 'toolA' },
      { name: 'toolB' },
      { name: 'toolC' },
    ]);

    // Deferred promises let us resolve out of call-order (C, then A, then B) to
    // prove the collected order comes from the input array, not completion timing.
    const deferred: Record<string, (value: { content: string }) => void> = {};
    mockMCPClient.callTool.mockImplementation((toolName: string) => {
      return new Promise((resolve) => {
        deferred[toolName] = resolve;
      });
    });

    const calls = [
      { name: 'toolA', arguments: '{}' },
      { name: 'toolB', arguments: '{}' },
      { name: 'toolC', arguments: '{}' },
    ];

    const collected: Array<{ name: string }> = [];
    const resultPromise = handler.processCalls(calls, {}, undefined, {
      onMcpToolCall: (entry) => collected.push(entry),
    });

    deferred.toolC({ content: 'C result' });
    deferred.toolA({ content: 'A result' });
    deferred.toolB({ content: 'B result' });

    const output = await resultPromise;

    expect(collected.map((entry) => entry.name)).toEqual(['toolA', 'toolB', 'toolC']);
    // Output shape/content is unaffected by the callback — same as calling
    // processCalls without options.
    expect(output).toBe(
      'MCP Tool Result (toolA): A result\nMCP Tool Result (toolB): B result\nMCP Tool Result (toolC): C result',
    );
  });

  it('processCalls returns the exact same output whether or not onMcpToolCall is provided', async () => {
    mockMCPClient.getAllTools.mockReturnValue([
      { name: 'toolX', description: 'x' },
      { name: 'toolY', description: 'y' },
    ]);
    mockMCPClient.callTool.mockImplementation((toolName: string) =>
      Promise.resolve({ content: `${toolName} result` }),
    );

    const calls = [
      { name: 'toolX', arguments: '{}' },
      { name: 'toolY', arguments: '{}' },
    ];

    const withoutCallback = await handler.processCalls(calls, {});
    const collected: unknown[] = [];
    const withCallback = await handler.processCalls(calls, {}, undefined, {
      onMcpToolCall: (entry) => collected.push(entry),
    });

    expect(withCallback).toEqual(withoutCallback);
    expect(collected).toHaveLength(2);
  });

  it('processCalls behaves exactly as before when called with no options argument at all', async () => {
    mockMCPClient.getAllTools.mockReturnValue([{ name: 'toolZ', description: 'z' }]);
    mockMCPClient.callTool.mockResolvedValue({ content: 'Z result' });

    const result = await handler.processCalls({ name: 'toolZ', arguments: '{}' }, {});

    // No options passed at all: return value is a bare string, exactly as
    // processCalls has always returned for a single successful call.
    expect(result).toBe('MCP Tool Result (toolZ): Z result');
  });
});
