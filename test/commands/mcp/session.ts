import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { beforeEach, expect, vi } from 'vitest';
import { createMcpServer } from '../../../src/commands/mcp/server';
import telemetry from '../../../src/telemetry';

export function mcpSession() {
  let client: Client;
  beforeEach(async () => {
    const record = vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    const server = await createMcpServer();
    client = new Client({ name: 'test-client', version: '1.0.0' });
    const [outgoing, incoming] = InMemoryTransport.createLinkedPair();
    await server.connect(incoming);
    await client.connect(outgoing);
    return async () => {
      record.mockRestore();
      await client.close();
      await server.close();
    };
  });

  async function read(tool: string, args: Record<string, unknown>, isError: boolean) {
    const response = await client.callTool({ name: tool, arguments: args });
    const content = response.content as { type: string; text: string }[];
    expect(content[0].type).toBe('text');
    expect(response.isError, content[0].text).toBe(isError);
    return content[0].text;
  }
  return {
    get client() {
      return client;
    },
    async anthropicExample(tool: string, field: string) {
      const { tools } = await client.listTools();
      const property = tools.find((t) => t.name === tool)?.inputSchema.properties?.[field] as {
        description: string;
      };
      const match = property.description.match(/"(anthropic:[^"]+)"/);
      expect(match).not.toBeNull();
      return match![1];
    },
    async call(tool: string, args: Record<string, unknown> = {}) {
      const result = JSON.parse(await read(tool, args, false));
      expect(result).toMatchObject({ tool, success: true, timestamp: expect.any(String) });
      return result.data;
    },
    error(tool: string, args: Record<string, unknown> = {}) {
      return read(tool, args, true);
    },
  };
}
