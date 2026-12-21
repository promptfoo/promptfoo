import { beforeEach, describe, expect, it, vi } from 'vitest';

function createSingleToolListResponse() {
  return {
    tools: [{ name: 'tool1', description: 'desc1', inputSchema: {} }],
  };
}

const createRemoteServerOptions = () => ({
  enabled: true,
  server: {
    url: 'http://localhost:3000',
  },
});

const mockGetEnvInt = vi.hoisted(() => vi.fn().mockReturnValue(undefined));
vi.mock('../../../src/envars', async () => ({
  ...(await vi.importActual<typeof import('../../../src/envars')>('../../../src/envars')),
  getEnvInt: (...args: unknown[]) => mockGetEnvInt(...args),
}));

const mockGetOAuthTokenWithExpiry = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    accessToken: 'mock-oauth-token',
    expiresAt: Date.now() + 3600000, // 1 hour from now
  }),
);
vi.mock('../../../src/providers/mcp/util', async () => ({
  ...(await vi.importActual<typeof import('../../../src/providers/mcp/util')>(
    '../../../src/providers/mcp/util',
  )),
  getOAuthTokenWithExpiry: (...args: unknown[]) => mockGetOAuthTokenWithExpiry(...args),
}));

const mcpMocks = vi.hoisted(() => {
  const mockClient = {
    _clientInfo: {},
    _capabilities: {},
    registerCapabilities: vi.fn(),
    assertCapability: vi.fn(),
    connect: vi.fn(),
    ping: vi.fn().mockResolvedValue({}),
    listTools: vi.fn().mockResolvedValue(createSingleToolListResponse()),
    callTool: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
  };

  const mockStdioTransport = {
    close: vi.fn().mockResolvedValue(undefined),
    connect: vi.fn(),
    start: vi.fn(),
    send: vi.fn(),
  };

  const mockStreamableHTTPTransport = {
    close: vi.fn().mockResolvedValue(undefined),
    connect: vi.fn(),
    start: vi.fn(),
    send: vi.fn(),
  };

  const mockSSETransport = {
    close: vi.fn().mockResolvedValue(undefined),
    connect: vi.fn(),
    start: vi.fn(),
    send: vi.fn(),
  };

  const MockClient = vi.fn(function MockClient() {
    return mockClient;
  });

  const MockStdioTransport = vi.fn(function MockStdioTransport() {
    return mockStdioTransport;
  });

  const MockStreamableHTTPTransport = vi.fn(function MockStreamableHTTPTransport() {
    return mockStreamableHTTPTransport;
  });

  const MockSSETransport = vi.fn(function MockSSETransport() {
    return mockSSETransport;
  });

  return {
    mockClient,
    mockStdioTransport,
    mockStreamableHTTPTransport,
    mockSSETransport,
    MockClient,
    MockSSETransport,
    MockStdioTransport,
    MockStreamableHTTPTransport,
  };
});

const { mockClient, mockSSETransport, mockStdioTransport, mockStreamableHTTPTransport } = mcpMocks;

// Mock the modules before importing them
vi.mock('@modelcontextprotocol/sdk/client/index.js', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    Client: mcpMocks.MockClient,
  };
});

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    StdioClientTransport: mcpMocks.MockStdioTransport,
  };
});

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    StreamableHTTPClientTransport: mcpMocks.MockStreamableHTTPTransport,
  };
});

vi.mock('@modelcontextprotocol/sdk/client/sse.js', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    SSEClientTransport: mcpMocks.MockSSETransport,
  };
});

import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import cliState from '../../../src/cliState';
import { MCPClient } from '../../../src/providers/mcp/client';

describe('MCPClient', () => {
  let mcpClient: MCPClient;

  beforeEach(() => {
    vi.clearAllMocks();
    mockClient.registerCapabilities.mockReset();
    mockClient.assertCapability.mockReset();
    mockClient.connect.mockReset();
    mockClient.ping.mockReset().mockResolvedValue({});
    mockClient.listTools.mockReset().mockResolvedValue(createSingleToolListResponse());
    mockClient.callTool.mockReset();
    mockClient.close.mockReset().mockResolvedValue(undefined);
    mockStdioTransport.close.mockReset().mockResolvedValue(undefined);
    mockStdioTransport.connect.mockReset();
    mockStdioTransport.start.mockReset();
    mockStdioTransport.send.mockReset();
    mockStreamableHTTPTransport.close.mockReset().mockResolvedValue(undefined);
    mockStreamableHTTPTransport.connect.mockReset();
    mockStreamableHTTPTransport.start.mockReset();
    mockStreamableHTTPTransport.send.mockReset();
    mockSSETransport.close.mockReset().mockResolvedValue(undefined);
    mockSSETransport.connect.mockReset();
    mockSSETransport.start.mockReset();
    mockSSETransport.send.mockReset();
    mockGetEnvInt.mockReset();
    mockGetEnvInt.mockReturnValue(undefined);
    // Reset the OAuth token mock to return a valid token by default
    mockGetOAuthTokenWithExpiry.mockReset();
    mockGetOAuthTokenWithExpiry.mockResolvedValue({
      accessToken: 'mock-oauth-token',
      expiresAt: Date.now() + 3600000, // 1 hour from now
    });
    cliState.basePath = undefined;
  });

  describe('initialize', () => {
    it('should initialize with remote server using StreamableHTTPClientTransport', async () => {
      // Reset mocks for this test
      mockClient.connect.mockResolvedValueOnce(undefined);
      mockClient.listTools.mockResolvedValueOnce(createSingleToolListResponse());

      mcpClient = new MCPClient(createRemoteServerOptions());

      await mcpClient.initialize();

      expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
        expect.any(URL),
        expect.objectContaining({ fetch: expect.any(Function) }),
      );
      expect(mockClient.connect).toHaveBeenCalledWith(mockStreamableHTTPTransport, {
        signal: expect.any(AbortSignal),
      });
    });

    it('should fall back to SSEClientTransport if StreamableHTTPClientTransport fails', async () => {
      // Reset mocks for this test
      mockClient.connect
        .mockImplementationOnce(function () {
          throw new Error('Connection failed');
        })
        .mockResolvedValueOnce(undefined);

      mockClient.listTools.mockResolvedValueOnce(createSingleToolListResponse());

      mcpClient = new MCPClient(createRemoteServerOptions());

      await mcpClient.initialize();

      expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
        expect.any(URL),
        expect.objectContaining({ fetch: expect.any(Function) }),
      );
      expect(SSEClientTransport).toHaveBeenCalledWith(
        expect.any(URL),
        expect.objectContaining({ fetch: expect.any(Function) }),
      );
      expect(mockClient.connect).toHaveBeenCalledTimes(2);
    });
  });
});
