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
  it('sends shared MCP definitions as sanitized parameters for each use', async () => {
    const tools = ['$defs', 'definitions'].map((key, index) => {
      const address = { $ref: `#/${key}/Address` };
      return {
        name: `route_${index}`,
        description: 'Find a route',
        inputSchema: {
          type: 'object' as const,
          properties: {
            from: address,
            to: { ...address, description: 'Destination' },
            stops: { type: 'array', items: address },
          },
          required: ['from', 'to'],
          [key]: {
            Address: {
              type: 'object',
              properties: {
                city: { type: 'string', default: 'Rome' },
                zone: { type: 'integer', enum: [1, 2] },
                extras: { type: 'array', items: false },
                color: {
                  type: index === 0 ? ['string', 'null'] : ['null', 'string'],
                  enum: ['red', null],
                },
              },
              required: ['city'],
              additionalProperties: false,
            },
          },
        },
      };
    });
    configure.mockImplementation((server) => {
      server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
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
      const body = await http.mock.calls[0][0].json();
      const address = {
        type: 'OBJECT',
        properties: {
          city: { type: 'STRING' },
          zone: { type: 'INTEGER' },
          extras: { type: 'ARRAY', items: {} },
          color: { type: 'STRING', nullable: true, enum: ['red'] },
        },
        required: ['city'],
      };
      expect(body.tools[0].functionDeclarations).toEqual(
        tools.map(({ name, description }) => ({
          name,
          description,
          parameters: {
            type: 'OBJECT',
            properties: {
              from: address,
              to: { ...address, description: 'Destination' },
              stops: { type: 'ARRAY', items: address },
            },
            required: ['from', 'to'],
          },
        })),
      );
    } finally {
      await provider.cleanup();
    }
  });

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
          properties: {
            limit: { type: 'number' },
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
