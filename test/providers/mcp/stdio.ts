import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { beforeEach, type Mock, vi } from 'vitest';
import { z } from 'zod';
import { createDeferred } from '../../util/utils';
import type { StdioServerParameters } from '@modelcontextprotocol/sdk/client/stdio.js';

export const connect =
  vi.fn<
    (
      params: StdioServerParameters,
      server: McpServer,
      transport: InMemoryTransport,
    ) => Promise<void>
  >();
export const lookup: Mock = vi.fn();

export const configure = vi.fn((server: McpServer, params: StdioServerParameters) => {
  const name = params.env?.PROMPTFOO_TEST_MCP_TOOL ?? 'lookup';
  server.registerTool(name, { inputSchema: z.looseObject({}) }, (args, { signal }) =>
    lookup(args, signal, server),
  );
});

function createTransport(params: StdioServerParameters) {
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const server = new McpServer({ name: 'records', version: '1' }, { capabilities: { tools: {} } });
  configure(server, params);
  local.start = async () => {
    await server.connect(remote);
    await connect(params, server, local);
  };
  return local;
}

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: createTransport,
}));

beforeEach(() => {
  configure.mockReset();
  connect.mockReset();
  lookup.mockReset();
});

export function pauseConnection() {
  const started = createDeferred<McpServer>();
  const ready = createDeferred<void>();
  connect.mockImplementationOnce((_, server) => {
    started.resolve(server);
    return ready.promise;
  });
  return { started: started.promise, resolve: ready.resolve, reject: ready.reject };
}
