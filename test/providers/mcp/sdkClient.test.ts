import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PaginatedMcpClient } from '../../../src/providers/mcp/sdkClient';
import { createDeferred } from '../../util/utils';
import type { ListToolsResult, Tool } from '@modelcontextprotocol/sdk/types.js';

describe('PaginatedMcpClient', () => {
  let client: PaginatedMcpClient;
  let server: Server;

  beforeEach(async () => {
    server = new Server({ name: 'server', version: '1' }, { capabilities: { tools: {} } });
    client = new PaginatedMcpClient({ name: 'client', version: '1' });
    const [toServer, toClient] = InMemoryTransport.createLinkedPair();
    await server.connect(toClient);
    await client.connect(toServer);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await client.close();
    await server.close();
  });

  function tool(name: string): Tool {
    return { name, inputSchema: { type: 'object' } };
  }

  function listPages(page: (cursor: string | undefined) => ListToolsResult) {
    const requested: (string | undefined)[] = [];
    server.setRequestHandler(ListToolsRequestSchema, ({ params }) => {
      requested.push(params?.cursor);
      return page(params?.cursor);
    });
    return requested;
  }

  it('retains output validation and required-task checks for tools from earlier pages', async () => {
    const typed: Tool = { ...tool('typed'), outputSchema: { type: 'object' } };
    const tasked: Tool = { ...tool('tasked'), execution: { taskSupport: 'required' } };
    const plain = tool('plain');
    const requested = listPages((cursor) =>
      cursor === undefined ? { tools: [typed, tasked], nextCursor: '' } : { tools: [plain] },
    );
    const called: string[] = [];
    server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
      called.push(params.name);
      return { content: [] };
    });

    expect(await client.listTools()).toEqual({ tools: [typed, tasked, plain] });
    expect(requested).toEqual([undefined, '']);
    await expect(client.callTool({ name: 'typed' })).rejects.toThrow(
      /did not return structured content/,
    );
    await expect(client.callTool({ name: 'tasked' })).rejects.toThrow(
      /requires task-based execution/,
    );
    await expect(client.callTool({ name: 'plain' })).resolves.toEqual({ content: [] });
    expect(called).toEqual(['typed', 'plain']);
  });

  it('stops when the server repeats a cursor', async () => {
    const requested = listPages(() => ({ tools: [], nextCursor: 'same' }));
    await expect(client.listTools()).rejects.toThrow('repeated tools/list pagination cursor');
    expect(requested).toEqual([undefined, 'same']);
  });

  it('propagates cancellation during a later page request', async () => {
    const controller = new AbortController();
    const requested = listPages((cursor) => {
      if (cursor === undefined) {
        return { tools: [], nextCursor: 'second' };
      }
      controller.abort(new Error('stop discovery'));
      return { tools: [] };
    });

    await expect(client.listTools(undefined, { signal: controller.signal })).rejects.toThrow(
      'stop discovery',
    );
    expect(requested).toEqual([undefined, 'second']);
  });

  it.each([
    { timeout: 100 },
    { timeout: 100, resetTimeoutOnProgress: true },
    { timeout: 100, maxTotalTimeout: 5_000 },
    { timeout: 5_000, maxTotalTimeout: 100 },
  ])('cancels a stalled second page at the listing deadline with %j', async (options) => {
    vi.useFakeTimers();
    const firstPage = createDeferred<void>();
    let secondPage: AbortSignal | undefined;
    server.setRequestHandler(ListToolsRequestSchema, async ({ params }, { signal }) => {
      if (params?.cursor === undefined) {
        await firstPage.promise;
        return { tools: [], nextCursor: 'next' };
      }
      secondPage = signal;
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      return { tools: [] };
    });
    const result = client.listTools(undefined, options).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(60);
    firstPage.resolve();
    await vi.advanceTimersByTimeAsync(39);
    expect(secondPage?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(secondPage?.aborted).toBe(true);
    expect(await result).toMatchObject({ message: expect.stringMatching(/timeout/i) });

    listPages(() => ({ tools: [tool('healthy')] }));
    await expect(client.listTools()).resolves.toEqual({ tools: [tool('healthy')] });
  });

  it.each([110, 200])('extends discovery on progress only up to %i ms', async (maxTotalTimeout) => {
    vi.useFakeTimers();
    const firstPage = createDeferred<void>();
    const lastPage = createDeferred<void>();
    server.setRequestHandler(ListToolsRequestSchema, async ({ params }) => {
      if (params?.cursor === undefined) {
        await firstPage.promise;
        const progressToken = params?._meta?.progressToken;
        if (progressToken === undefined) {
          throw new Error('Expected a progress token');
        }
        await server.notification({
          method: 'notifications/progress',
          params: { progressToken, progress: 1 },
        });
        return { tools: [], nextCursor: 'next' };
      }
      await lastPage.promise;
      return { tools: [tool('last')] };
    });

    const onprogress = vi.fn();
    const result = client
      .listTools(undefined, {
        timeout: 100,
        maxTotalTimeout,
        resetTimeoutOnProgress: true,
        onprogress,
      })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(60);
    firstPage.resolve();
    await vi.advanceTimersByTimeAsync(60);
    lastPage.resolve();
    expect(onprogress).toHaveBeenCalledWith({ progress: 1 });
    if (maxTotalTimeout < 120) {
      expect(await result).toMatchObject({ message: expect.stringMatching(/timeout/i) });
    } else {
      expect(await result).toEqual({ tools: [tool('last')] });
    }
  });

  it('returns a single page when the caller supplies a cursor', async () => {
    const requested = listPages(() => ({ tools: [], nextCursor: 'next' }));
    await expect(client.listTools({ cursor: '' })).resolves.toEqual({
      tools: [],
      nextCursor: 'next',
    });
    expect(requested).toEqual(['']);
  });

  function numberedPages(total: number) {
    return listPages((cursor) => {
      const page = Number(cursor ?? 1);
      return {
        tools: [tool(String(page))],
        nextCursor: page < total ? String(page + 1) : undefined,
      };
    });
  }

  it('accepts a catalog ending on page 100', async () => {
    const requested = numberedPages(100);
    const result = await client.listTools();
    expect(result.tools).toHaveLength(100);
    expect(result.tools.at(-1)?.name).toBe('100');
    expect(requested).toHaveLength(100);
    expect(result.nextCursor).toBeUndefined();
  });

  it('stops before requesting page 101 even when every cursor is distinct', async () => {
    const requested = numberedPages(101);
    await expect(client.listTools()).rejects.toThrow('limit of 100 pages');
    expect(requested).toHaveLength(100);
  });

  it('limits the total number of tools across pages', async () => {
    const requested = listPages((cursor) => ({
      tools: Array.from({ length: 5_001 }, (_, i) => tool(`tool-${cursor ?? 'first'}-${i}`)),
      nextCursor: cursor === undefined ? 'second' : undefined,
    }));
    await expect(client.listTools()).rejects.toThrow('limit of 10000 tools');
    expect(requested).toEqual([undefined, 'second']);
  });

  it('limits the cumulative UTF-8 size of tool descriptions across pages', async () => {
    const description = 'é'.repeat(4 * 1024 * 1024);
    const requested = listPages((cursor) => ({
      tools: [{ ...tool(cursor ?? 'first'), description }],
      nextCursor: cursor === undefined ? 'second' : undefined,
    }));
    await expect(client.listTools()).rejects.toThrow('limit of 16777216 bytes');
    expect(requested).toEqual([undefined, 'second']);
  });
});
