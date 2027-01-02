import { setImmediate as nextTurn } from 'node:timers/promises';

import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../../src/cache';
import { AIStudioChatProvider } from '../../../src/providers/google/ai.studio';
import { VertexChatProvider } from '../../../src/providers/google/vertex';
import { configure, connect, pauseConnection } from '../mcp/stdio';
import { mockHttp } from '../mockHttp';

const http = mockHttp('GOOGLE_');
const servers = [{ command: 'records' }];

describe.each([
  { service: 'AI Studio', Provider: AIStudioChatProvider },
  { service: 'Vertex Express', Provider: VertexChatProvider },
])('$service MCP tools', ({ Provider }) => {
  it('omits the tools field when the MCP server exposes no tools', async () => {
    configure.mockImplementation((server) => {
      server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
    });
    http.mockResolvedValueOnce(
      Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }),
    );
    const provider = new Provider('gemini-2.5-pro', {
      config: { apiKey: 'key', expressMode: true, mcp: { enabled: true, servers } },
    });
    try {
      expect(await withCacheEnabled(false, () => provider.callApi('test'))).toMatchObject({
        output: 'ok',
      });
      expect(await http.mock.calls[0][0].json()).not.toHaveProperty('tools');
    } finally {
      await provider.cleanup();
    }
  });

  it('keeps search available when a disabled MCP function has an unsupported union', async () => {
    const inputSchema = {
      type: 'object' as const,
      properties: { id: { $ref: '#/$defs/Id' } },
      $defs: { Id: { type: ['integer', 'string'] } },
    };
    configure.mockImplementation((server) => {
      server.server.setRequestHandler(ListToolsRequestSchema, () => ({
        tools: [{ name: 'unused', inputSchema }],
      }));
    });
    http.mockResolvedValueOnce(
      Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }),
    );
    const provider = new Provider('gemini-2.5-pro', {
      config: {
        apiKey: 'key',
        expressMode: true,
        mcp: { enabled: true, servers },
        tools: [{ googleSearch: {} }],
        tool_choice: 'none',
      },
    });
    try {
      await withCacheEnabled(false, () => provider.callApi('search'));
      expect((await http.mock.calls[0][0].json()).tools).toEqual([{ googleSearch: {} }]);
    } finally {
      await provider.cleanup();
    }
  });

  it('retries failed MCP startup and sends sanitized schemas alongside configured tools (#6902)', async () => {
    const startup = pauseConnection();
    const schema = [
      {
        name: 'analyze_prompt',
        description: 'Analyze prompts',
        inputSchema: {
          $schema: 'http://json-schema.org/draft-07/schema#',
          type: 'object' as const,
          additionalProperties: false,
          required: ['prompts'],
          $defs: { Limit: { type: ['number', 'integer'], default: 5 } },
          properties: {
            limit: { $ref: '#/$defs/Limit' },
            prompts: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  severity: { type: 'string', enum: ['low', 'high'], default: 'low' },
                },
              },
            },
          },
        },
      },
      {
        name: 'search_documents',
        description: 'Search',
        inputSchema: { type: 'object' as const },
      },
    ];
    configure.mockImplementation((server) => {
      server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: schema }));
    });
    http.mockResolvedValue(
      Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }),
    );
    const provider = new Provider('gemini-2.5-pro', {
      config: {
        apiKey: 'key',
        expressMode: true,
        mcp: { enabled: true, servers },
        tools: [{ functionDeclarations: [{ name: 'local' }] }],
      },
    });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const failed = await startup.started;
      const first = provider.callApi('Analyze this');
      startup.reject(new Error('MCP connection closed'));
      await expect(first).rejects.toThrow('MCP connection closed');
      expect(http).not.toHaveBeenCalled();
      expect(failed.isConnected()).toBe(false);
      await nextTurn();
      expect(unhandled).not.toHaveBeenCalled();

      await expect(
        withCacheEnabled(false, () => provider.callApi('Analyze this')),
      ).resolves.toMatchObject({ output: 'ok' });
      const { tools } = await http.mock.calls[0][0].json();
      const declarations = tools.flatMap(
        (tool: { functionDeclarations: unknown[] }) => tool.functionDeclarations,
      );
      expect(declarations).toHaveLength(3);
      expect(declarations).toContainEqual({
        name: 'analyze_prompt',
        description: 'Analyze prompts',
        parameters: {
          type: 'OBJECT',
          required: ['prompts'],
          properties: {
            limit: { type: 'NUMBER' },
            prompts: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: { severity: { type: 'STRING', enum: ['low', 'high'] } },
              },
            },
          },
        },
      });
      expect(declarations).toContainEqual({
        name: 'search_documents',
        description: 'Search',
        parameters: { type: 'OBJECT', properties: {} },
      });
      expect(declarations).toContainEqual({ name: 'local' });
      expect(connect.mock.calls[1][1].isConnected()).toBe(true);
    } finally {
      process.off('unhandledRejection', unhandled);
      await provider.cleanup();
    }
    expect(connect.mock.calls[1][1].isConnected()).toBe(false);
  });
});

it('keeps a disabled MCP server disconnected', async () => {
  const provider = new AIStudioChatProvider('gemini-2.5-pro', {
    config: { mcp: { enabled: false, servers } },
  });
  await provider.cleanup();
  expect(connect).not.toHaveBeenCalled();
});
