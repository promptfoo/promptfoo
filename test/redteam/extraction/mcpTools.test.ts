import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import { MCPProvider } from '../../../src/providers/mcp';
import { providerRegistry } from '../../../src/providers/providerRegistry';
import { extractMcpToolsInfo } from '../../../src/redteam/extraction/mcpTools';
import { createMockProvider } from '../../factories/provider';
import { connect } from '../../providers/mcp/stdio';

afterEach(() => providerRegistry.shutdownAll());

describe('extractMcpToolsInfo', () => {
  it('ignores non-MCP providers and omits cache lines when no cache metadata is advertised', async () => {
    const provider = new MCPProvider({ config: { server: { name: 'legacy', command: 'mcp' } } });
    const output = await extractMcpToolsInfo([createMockProvider({ id: 'mcp' }), provider]);
    expect(output).toContain('Available MCP tools:');
    expect(output).not.toContain('MCP tool list cache metadata:');
    expect(output).toContain('"name":"lookup"');
  });

  it('keeps discovery metadata available without sending it to generation providers', async () => {
    const ui = { resourceUri: 'ui://analytics/panel', permissions: ['microphone'] };
    const tool = {
      name: 'panel',
      description: 'Render panel',
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      annotations: { destructiveHint: true },
      _meta: { ui },
    };
    connect.mockImplementationOnce(async (_, server) => {
      server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [tool],
        ttlMs: 300000,
        cacheScope: 'public',
      }));
    });
    const provider = new MCPProvider({ config: { server: { name: 'analytics', command: 'mcp' } } });
    const output = await extractMcpToolsInfo([provider]);
    expect(await provider.getAvailableTools()).toEqual([tool]);
    expect(provider.getToolListCacheMetadata()).toEqual({
      analytics: { ttlMs: 300000, cacheScope: 'public' },
    });
    expect(output.trim().split('\n')).toEqual([
      'Available MCP tools:',
      JSON.stringify({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      }),
    ]);
  });
});
