import logger from '../../logger';
import { MCPProvider } from '../../providers/mcp/index';
import { getProviderPath } from './providerPath';

import type { MCPTool } from '../../providers/mcp/types';
import type { ApiProvider } from '../../types/index';

/**
 * Helper function to check if a provider path indicates an MCP provider
 */
function isMcpProviderPath(providerPath: string): boolean {
  return providerPath === 'mcp' || providerPath.startsWith('mcp:');
}

// Discovery also exposes opaque server metadata and cache keys (possibly URLs).
// Only send the fields needed to construct tool calls to generation providers.
export function getMcpToolInputs(tools: MCPTool[]) {
  return tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

/**
 * Extract tools information from MCP providers and format for red team purpose
 */
export async function extractMcpToolsInfo(providers: ApiProvider[]): Promise<string> {
  const mcpProviders: MCPProvider[] = [];

  // Find MCP providers
  for (const provider of providers) {
    const providerPath = getProviderPath(provider);
    if (providerPath && isMcpProviderPath(providerPath) && provider instanceof MCPProvider) {
      mcpProviders.push(provider);
    }
  }

  if (mcpProviders.length === 0) {
    return '';
  }

  const toolsInfo: string[] = [];

  for (const mcpProvider of mcpProviders) {
    try {
      const tools = getMcpToolInputs(await mcpProvider.getAvailableTools());

      if (tools.length > 0) {
        toolsInfo.push('\nAvailable MCP tools:');

        for (const tool of tools) {
          toolsInfo.push(JSON.stringify(tool));
        }
      }
    } catch (error) {
      logger.warn(
        `Failed to get tools from MCP provider: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return toolsInfo.join('\n');
}
