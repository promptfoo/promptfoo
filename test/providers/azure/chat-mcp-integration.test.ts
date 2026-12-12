import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AzureChatCompletionProvider } from '../../../src/providers/azure/chat';
import { FunctionCallbackHandler } from '../../../src/providers/functionCallbackUtils';
import { MCPClient } from '../../../src/providers/mcp/client';
import { configure, connect, lookup } from '../mcp/stdio';
import { mockHttp } from '../mockHttp';
import { withoutCache } from '../openai/shared';

const http = mockHttp('AZURE_');

const empty = { type: 'object' as const, properties: {} };
const schema = {
  type: 'object' as const,
  additionalProperties: false,
  properties: { category: { type: 'string' }, limit: { type: 'number' } },
  required: ['category'],
};
const tool = {
  name: 'list_resources',
  description: 'List resources',
  inputSchema: { ...schema, $schema: 'http://json-schema.org/draft-07/schema#' },
};
const status = { name: 'status', inputSchema: { ...empty, required: [] } };
const ping = { name: 'ping', inputSchema: { type: 'object' as const } };
const call = {
  id: 'lookup',
  type: 'function',
  function: { name: 'list_resources', arguments: '{"category":"buttons"}' },
};
const callback = vi.fn(async () => 'local result');
const mcp = { enabled: true, servers: [{ command: 'resources' }] };

describe('MCP tools in Azure chat', () => {
  aroundEach(withoutCache);
  beforeEach(() => {
    callback.mockClear();
    configure.mockImplementation((server) => {
      server.server.setRequestHandler(ListToolsRequestSchema, () => ({
        tools: [tool, status, ping],
      }));
      server.server.setRequestHandler(CallToolRequestSchema, ({ params }) => lookup(params));
    });
    http.mockImplementation(async () =>
      Response.json({ choices: [{ message: { content: null, tool_calls: [call] } }] }),
    );
  });

  async function ask(config: {
    mcp?: typeof mcp;
    functionToolCallbacks?: Record<string, string | typeof callback>;
  }) {
    const provider = new AzureChatCompletionProvider('writer', {
      config: { apiKey: 'key', apiHost: 'models.example', ...config },
    });
    try {
      const result = await provider.callApi('Find buttons');
      return result.output;
    } finally {
      await provider.cleanup();
    }
  }

  it('advertises the discovered tool and prefers it over a same-name local callback', async ({
    onTestFinished,
  }) => {
    const processCall = vi.spyOn(FunctionCallbackHandler.prototype, 'processCall');
    onTestFinished(() => processCall.mockRestore());
    lookup.mockResolvedValue({ content: [{ type: 'text', text: 'button-tokens.json' }] });
    expect(await ask({ mcp, functionToolCallbacks: { list_resources: callback } })).toMatch(
      /MCP Tool Result .*list_resources.*button-tokens.json/,
    );
    const body = await http.mock.calls[0][0].json();
    expect(body.tools).toEqual([
      {
        type: 'function',
        function: { name: 'list_resources', description: 'List resources', parameters: schema },
      },
      { type: 'function', function: { name: 'status', description: '', parameters: empty } },
      {
        type: 'function',
        function: { name: 'ping', description: '', parameters: empty },
      },
    ]);
    expect(lookup).toHaveBeenCalledExactlyOnceWith({
      name: 'list_resources',
      arguments: { category: 'buttons' },
    });
    expect(callback).not.toHaveBeenCalled();
    expect(processCall).toHaveBeenCalledOnce();
    await expect(processCall.mock.results[0].value).resolves.toEqual({
      output: 'MCP Tool Result (list_resources): [{"type":"text","text":"button-tokens.json"}]',
      isError: false,
      toolCall: {
        name: 'list_resources',
        arguments: { category: 'buttons' },
        result: '[{"type":"text","text":"button-tokens.json"}]',
        isError: false,
        source: 'mcp',
      },
    });
  });

  it('returns the MCP diagnostic when the server rejects the tool request', async ({
    onTestFinished,
  }) => {
    const processCall = vi.spyOn(FunctionCallbackHandler.prototype, 'processCall');
    onTestFinished(() => processCall.mockRestore());
    lookup.mockRejectedValue(new Error('resources unavailable'));
    expect(await ask({ mcp })).toMatch(
      /^MCP Tool Error \(list_resources\): .*resources unavailable$/,
    );
    expect(processCall).toHaveBeenCalledOnce();
    await expect(processCall.mock.results[0].value).resolves.toEqual({
      output: expect.stringMatching(/^MCP Tool Error \(list_resources\): .*resources unavailable$/),
      isError: true,
      toolCall: {
        name: 'list_resources',
        arguments: { category: 'buttons' },
        result: expect.stringMatching(/resources unavailable$/),
        isError: true,
        source: 'mcp',
      },
    });
  });

  it('returns the error content from the discovered server', async () => {
    lookup.mockResolvedValue({ content: [{ type: 'text', text: 'denied' }], isError: true });
    expect(await ask({ mcp })).toBe(
      'MCP Tool Error (list_resources): [{"type":"text","text":"denied"}]',
    );
  });

  it('supplies a diagnostic when the MCP client returns an empty error string', async ({
    onTestFinished,
  }) => {
    const request = vi
      .spyOn(MCPClient.prototype, 'callTool')
      .mockResolvedValueOnce({ content: '', isError: true });
    onTestFinished(() => request.mockRestore());
    expect(await ask({ mcp })).toBe(
      'MCP Tool Error (list_resources): Tool returned an error result',
    );
  });

  it('combines discovered tools, inline callbacks and unhandled calls in model order', async () => {
    const local = { ...call, function: { ...call.function, name: 'local' } };
    const unknown = { ...local, type: 'unknown' };
    http.mockResolvedValueOnce(
      Response.json({
        choices: [{ message: { tool_calls: [local, unknown, call] } }],
      }),
    );
    lookup.mockResolvedValue({ content: [{ type: 'text', text: 'found' }] });
    const result = await ask({
      mcp,
      functionToolCallbacks: { local: 'args => ({local: JSON.parse(args).category})' },
    });
    expect(result).toBe(
      [
        '{"local":"buttons"}',
        JSON.stringify(unknown),
        'MCP Tool Result (list_resources): [{"type":"text","text":"found"}]',
      ].join('\n'),
    );
    expect(lookup).toHaveBeenCalledOnce();
  });

  it.each([
    ['', {}],
    [undefined, {}],
    [{ category: 'buttons' }, { category: 'buttons' }],
  ])('sends model arguments %j to the discovered tool', async (args, parsed) => {
    http.mockResolvedValueOnce(
      Response.json({
        choices: [{ message: { function_call: { name: 'list_resources', arguments: args } } }],
      }),
    );
    lookup.mockResolvedValue({ content: [] });
    expect(await ask({ mcp })).toBe('MCP Tool Result (list_resources): []');
    expect(lookup).toHaveBeenCalledExactlyOnceWith({ name: 'list_resources', arguments: parsed });
  });

  it('preserves the original tools array when none of the calls belongs to the catalog', async () => {
    const tool_calls = ['local', 'external'].map((name) => ({
      ...call,
      id: name,
      function: { ...call.function, name },
    }));
    http.mockResolvedValueOnce(Response.json({ choices: [{ message: { tool_calls } }] }));
    expect(await ask({ mcp })).toEqual(tool_calls);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('reports malformed model arguments before contacting the discovered tool', async () => {
    http.mockResolvedValueOnce(
      Response.json({
        choices: [{ message: { function_call: { name: 'list_resources', arguments: 'bad' } } }],
      }),
    );
    expect(await ask({ mcp })).toMatch(/^MCP Tool Error \(list_resources\): /);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('uses the local callback with MCP disabled', async () => {
    expect(await ask({ functionToolCallbacks: { list_resources: callback } })).toBe('local result');
    expect(connect).not.toHaveBeenCalled();
  });
});
