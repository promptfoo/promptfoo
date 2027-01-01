import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, aroundEach, expect, it } from 'vitest';
import { z } from 'zod';
import {
  McpConfigInputSchema,
  OpenAiChatConfigInputSchema,
  OpenAiResponsesConfigInputSchema,
} from '../../../src/contracts';
import { loadApiProvider } from '../../../src/providers';
import { MCPProvider } from '../../../src/providers/mcp';
import { OpenAiChatCompletionProvider } from '../../../src/providers/openai/chat';
import { OpenAiResponsesProvider } from '../../../src/providers/openai/responses';
import { providerRegistry } from '../../../src/providers/providerRegistry';
import { createResponseMessage } from '../../factories/literalFixtures';
import { configure, connect, lookup } from '../mcp/stdio';
import { mockHttp } from '../mockHttp';
import { withoutCache } from './shared';
import type OpenAI from 'openai';

const http = mockHttp('OPENAI_');
aroundEach(withoutCache);
afterEach(async () => await providerRegistry.shutdownAll());

const local = { enabled: true, server: { command: 'fixture' } };

it('Chat advertises the local MCP tool and sends it the model arguments', async () => {
  configure.mockImplementationOnce((server) => {
    server.registerTool(
      'lookup',
      { description: 'Find a record', inputSchema: z.strictObject({ id: z.number() }) },
      lookup,
    );
  });
  lookup.mockImplementation(({ id }) => ({ content: [{ type: 'text', text: `Record ${id}` }] }));
  const config = OpenAiChatConfigInputSchema.parse({ apiKey: 'key', mcp: local });
  const chat = new OpenAiChatCompletionProvider('gpt-4.1', { config });
  const call = {
    id: 'call_1',
    type: 'function',
    function: { name: 'lookup', arguments: '{"id":7}' },
  };
  http.mockResolvedValueOnce(
    Response.json({
      choices: [
        { message: { role: 'assistant', tool_calls: [call] }, finish_reason: 'tool_calls' },
      ],
    }),
  );
  expect((await chat.callApi('Look it up')).output).toMatch(
    /^MCP Tool Result \(lookup\): .*Record 7/,
  );
  expect(connect.mock.calls[0][0].command).toBe('fixture');
  expect(lookup).toHaveBeenCalledOnce();
  expect((await http.mock.calls[0][0].json()).tools).toMatchObject([
    {
      type: 'function',
      function: {
        name: 'lookup',
        description: 'Find a record',
        parameters: { properties: { id: { type: 'number' } }, required: ['id'] },
      },
    },
  ]);
});

it.each(['$defs', 'definitions'])('Chat keeps MCP %s references intact', async (key) => {
  const address = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] };
  const ref = { $ref: `#/${key}/Address` };
  const parameters = {
    type: 'object' as const,
    properties: { from: ref, to: ref },
    required: ['from', 'to'],
    additionalProperties: false,
    [key]: { Address: address },
  };
  configure.mockImplementationOnce((server) => {
    server.server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [{ name: 'route', inputSchema: structuredClone(parameters) }],
    }));
  });
  const config = OpenAiChatConfigInputSchema.parse({ apiKey: 'key', mcp: local });
  const chat = new OpenAiChatCompletionProvider('gpt-4.1', { config });
  http.mockResolvedValueOnce(
    Response.json({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }),
  );

  expect((await chat.callApi('Find a route')).output).toBe('OK');
  const body = await http.mock.calls[0][0].json();
  expect(body.tools[0].function.parameters).toEqual(parameters);
});

it('sends portable defaults to the tool and replaces them with in-process options', async () => {
  const defaults = {
    session: 'id',
    count: 0,
    enabled: false,
    nested: [null, { items: [1, 'x', true] }],
    scope: 'config',
  };
  const config = McpConfigInputSchema.parse({
    ...local,
    defaultArgs: defaults,
    responseParser: '({ legacy: result.structuredContent })',
  });
  const prompt = '{"tool":"lookup","args":{"scope":"call","id":7}}';
  lookup.mockImplementation((args) => ({ content: [], structuredContent: args }));
  const portable = await loadApiProvider('mcp', { options: { config } });
  expect((await portable.callApi(prompt)).output).toEqual({
    legacy: { ...defaults, scope: 'call', id: 7 },
  });
  const custom = new MCPProvider({
    config: {
      ...config,
      transformResponse: (raw: { structuredContent: unknown }) => ({
        output: raw.structuredContent,
      }),
    },
    defaultArgs: { scope: 'constructor', constructorOnly: true },
  });
  expect((await custom.callApi(prompt)).output).toEqual({
    scope: 'call',
    constructorOnly: true,
    id: 7,
  });
  expect(lookup).toHaveBeenCalledTimes(2);
});

it('Responses sends hosted tools with explicit and omitted filters without starting a local client', async () => {
  const nativeTools = [
    {
      type: 'mcp',
      server_label: 'fixture',
      server_url: 'https://mcp.example.test',
      require_approval: 'never',
    },
    { type: 'function', name: 'ping', parameters: null, strict: null },
    { type: 'code_interpreter', container: { type: 'auto', memory_limit: '4g' } },
  ] satisfies OpenAI.Responses.Tool[];
  const filters = { type: 'mcp', allowed_tools: null, headers: null, require_approval: null };
  const tools = [
    ...nativeTools,
    {
      ...filters,
      server_label: 'connector',
      connector_id: 'connector_googledrive',
      defer_loading: false,
    },
    { ...filters, server_label: 'tunnel', tunnel_id: 'tunnel_fixture', defer_loading: true },
  ];
  const config = OpenAiResponsesConfigInputSchema.parse({ apiKey: 'key', tools });
  const provider = new OpenAiResponsesProvider('gpt-4.1', { config });
  http.mockResolvedValueOnce(Response.json({ output: [createResponseMessage('hosted result')] }));
  expect((await provider.callApi('Look it up')).output).toBe('hosted result');
  expect((await http.mock.calls[0][0].json()).tools).toEqual(tools);
  expect(connect).not.toHaveBeenCalled();
});
