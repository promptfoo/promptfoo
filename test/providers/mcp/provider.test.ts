import { beforeEach, describe, expect, it, vi } from 'vitest';
import logger from '../../../src/logger';
import * as transformUtils from '../../../src/providers/transformUtils';
import { createDeferred } from '../../util/utils';

const createStructuredToolResult = () => ({
  content: [{ type: 'text', text: 'raw response' }],
  structuredContent: { answer: 'structured response' },
});

const createTraversalErrorResult = () => ({
  content: [{ type: 'text', text: 'Path traversal not allowed' }],
  isError: true,
});

const mcpClientMock = vi.hoisted(() => ({
  initialize: vi.fn().mockResolvedValue(undefined),
  getAllTools: vi.fn().mockReturnValue([]),
  callTool: vi.fn(),
  cleanup: vi.fn().mockResolvedValue(undefined),
  connectedServers: ['test-server'],
}));

vi.mock('../../../src/providers/mcp/client', () => ({
  MCPClient: vi.fn(function MockMCPClient() {
    return mcpClientMock;
  }),
}));

import { MCPProvider } from '../../../src/providers/mcp';

function createContext(payload: Record<string, unknown>) {
  return {
    vars: { prompt: JSON.stringify(payload) },
  } as any;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('MCPProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mcpClientMock.initialize.mockReset().mockResolvedValue(undefined);
    mcpClientMock.getAllTools.mockReset().mockReturnValue([]);
    mcpClientMock.callTool.mockReset();
    mcpClientMock.cleanup.mockReset().mockResolvedValue(undefined);
  });

  it('reads connected servers before a tool call and clears the accessor after cleanup', async () => {
    const initializing = deferred();
    mcpClientMock.initialize.mockReturnValueOnce(initializing.promise);
    const provider = new MCPProvider({ config: { enabled: true } });
    try {
      expect(provider.getConnectedServers()).toEqual(['test-server']);
      initializing.resolve();
      await initializing.promise;
      expect(provider.getConnectedServers()).toEqual(['test-server']);
    } finally {
      initializing.resolve();
      await provider.cleanup();
    }
    expect(provider.getConnectedServers()).toEqual([]);
  });

  it('should preserve existing output behavior without a response transform', async () => {
    const rawResult = createStructuredToolResult();
    mcpClientMock.callTool.mockResolvedValue({
      content: 'normalized response',
      raw: rawResult,
    });

    const provider = new MCPProvider({ config: { enabled: true } });
    const payload = { tool: 'lookup_user', args: { id: '123' } };

    await expect(provider.callApi('', createContext(payload))).resolves.toEqual({
      output: 'normalized response',
      raw: rawResult,
      metadata: {
        toolName: 'lookup_user',
        toolArgs: { id: '123' },
        originalPayload: payload,
      },
    });
  });

  it.each(['callApi', 'callTool'] as const)(
    'does not dispatch %s after cancellation during initialization',
    async (method) => {
      const initialization = deferred();
      mcpClientMock.initialize.mockReturnValue(initialization.promise);
      const provider = new MCPProvider({ config: { enabled: true } });
      const abort = new AbortController();
      const reason = new Error('initialization cancelled');
      const pending =
        method === 'callApi'
          ? provider.callApi(JSON.stringify({ tool: 'ping' }), undefined, {
              abortSignal: abort.signal,
            })
          : provider.callTool('ping', {}, abort.signal);
      void pending.catch(() => {});
      try {
        abort.abort(reason);
        initialization.resolve();
        await expect(pending).rejects.toBe(reason);
        expect(mcpClientMock.callTool).not.toHaveBeenCalled();
      } finally {
        initialization.resolve();
        await Promise.allSettled([pending]);
      }
    },
  );

  it('passes cancellation through an active MCP tool call and preserves its cause', async () => {
    const started = deferred();
    mcpClientMock.callTool.mockImplementation(
      (_name, _args, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          started.resolve();
        }),
    );
    const provider = new MCPProvider({ config: { enabled: true } });
    const abort = new AbortController();
    const reason = new Error('active request cancelled');
    const pending = provider.callApi(JSON.stringify({ tool: 'ping' }), undefined, {
      abortSignal: abort.signal,
    });
    void pending.catch(() => {});
    try {
      await started.promise;
      expect(mcpClientMock.callTool).toHaveBeenCalledExactlyOnceWith('ping', {}, abort.signal);
      abort.abort(reason);
      await expect(pending).rejects.toBe(reason);
    } finally {
      abort.abort(reason);
      await Promise.allSettled([pending]);
    }
  });

  it.each(['callApi', 'callTool'])(
    'withholds %s data when a transform is cancelled',
    async (method) => {
      const started = deferred();
      const release = deferred();
      const provider = new MCPProvider({
        config: {
          enabled: true,
          defaultArgs: { sessionToken: 'private-default' },
          transformResponse: async () => {
            started.resolve();
            await release.promise;
            return 'filtered output';
          },
        },
      });
      mcpClientMock.callTool.mockResolvedValue({ content: 'private result' });
      const abort = new AbortController();
      const args = { apiKey: 'private-input' };
      const result =
        method === 'callApi'
          ? provider.callApi(JSON.stringify({ tool: 'ping', args }), undefined, {
              abortSignal: abort.signal,
            })
          : provider.callTool('ping', args, abort.signal);

      await started.promise;
      abort.abort('transform cancelled');
      try {
        await expect(result).rejects.toBe(abort.signal.reason);
      } finally {
        release.resolve();
      }
    },
  );

  it('observes a transform load failure after a tool call cancels during startup', async () => {
    const initialization = deferred();
    const loading = createDeferred<never>();
    const load = vi
      .spyOn(transformUtils, 'loadTransformModule')
      .mockReturnValueOnce(loading.promise);
    mcpClientMock.initialize.mockReturnValueOnce(initialization.promise);
    mcpClientMock.callTool.mockResolvedValue({ content: 'raw result' });
    const provider = new MCPProvider({ config: { enabled: true } });
    const abort = new AbortController();
    const error = new Error('Could not load transform');
    try {
      const result = provider.callTool('ping', {}, abort.signal);
      abort.abort();
      await expect(result).rejects.toBe(abort.signal.reason);

      loading.reject(error);
      await new Promise<void>((resolve) => setImmediate(resolve));
      initialization.resolve();
      await expect(provider.callTool('ping', {})).rejects.toBe(error);
    } finally {
      initialization.resolve();
      await provider.cleanup();
      load.mockRestore();
    }
  });

  it('merges config.defaultArgs into tool calls, with per-call args winning', async () => {
    mcpClientMock.callTool.mockResolvedValue({ content: 'ok', raw: {} });

    const provider = new MCPProvider({
      config: {
        enabled: true,
        defaultArgs: { session_id: 'sess-1', user_role: 'customer' },
      },
    });
    await provider.callApi(
      '',
      createContext({ tool: 'lookup_user', args: { id: '123', user_role: 'admin' } }),
    );

    expect(mcpClientMock.callTool).toHaveBeenCalledWith('lookup_user', {
      session_id: 'sess-1',
      user_role: 'admin',
      id: '123',
    });
  });

  it('keeps tool argument values out of debug logs and credentials out of saved metadata', async () => {
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
    const configuredToken = 'configured-value';
    const configuredPassword = 'nested-value';
    const customValue = 'opaque-custom-value';
    const promptKey = 'prompt-value';
    const transform = vi.fn((_result, _content, context) => {
      expect(context.toolArgs.sessionToken).toBe(configuredToken);
      return { output: 'ok' };
    });
    mcpClientMock.callTool.mockResolvedValue({ content: 'ok', raw: {} });

    try {
      const provider = new MCPProvider({
        config: {
          enabled: true,
          defaultArgs: {
            sessionToken: configuredToken,
            custom: customValue,
            nested: { password: configuredPassword },
          },
          transformResponse: transform,
        },
      });
      const result = await provider.callApi(
        '',
        createContext({ tool: 'lookup_user', args: { apiKey: promptKey, id: '123' } }),
      );

      expect(mcpClientMock.callTool).toHaveBeenCalledWith('lookup_user', {
        sessionToken: configuredToken,
        custom: customValue,
        nested: { password: configuredPassword },
        apiKey: promptKey,
        id: '123',
      });
      expect(transform).toHaveBeenCalledOnce();
      expect(result.metadata).toEqual({
        toolName: 'lookup_user',
        toolArgs: {
          sessionToken: '[REDACTED]',
          custom: customValue,
          nested: { password: '[REDACTED]' },
          apiKey: '[REDACTED]',
          id: '123',
        },
        originalPayload: { tool: 'lookup_user', args: { apiKey: '[REDACTED]', id: '123' } },
      });
      expect(debug).toHaveBeenCalledWith('MCP Provider calling tool', {
        toolName: 'lookup_user',
        argumentNames: ['sessionToken', 'custom', 'nested', 'apiKey', 'id'],
      });
      const debugCalls = JSON.stringify(debug.mock.calls);
      for (const value of [configuredToken, configuredPassword, customValue, promptKey]) {
        expect(debugCalls).not.toContain(value);
      }
    } finally {
      debug.mockRestore();
    }
  });

  it('still accepts defaultArgs passed as a constructor option', async () => {
    mcpClientMock.callTool.mockResolvedValue({ content: 'ok', raw: {} });

    const provider = new MCPProvider({
      config: { enabled: true },
      defaultArgs: { session_id: 'from-options' },
    });
    await provider.callApi('', createContext({ tool: 'lookup_user', args: { id: '123' } }));

    expect(mcpClientMock.callTool).toHaveBeenCalledWith('lookup_user', {
      session_id: 'from-options',
      id: '123',
    });
  });

  it('applies defaults to direct tool calls and reports the arguments actually sent', async () => {
    mcpClientMock.callTool.mockResolvedValue({ content: 'ok', raw: {} });
    const provider = new MCPProvider({
      config: { enabled: true, defaultArgs: { session: 'default', role: 'customer' } },
    });

    const result = await provider.callTool('lookup_user', { role: 'admin' });

    expect(mcpClientMock.callTool).toHaveBeenCalledWith('lookup_user', {
      session: 'default',
      role: 'admin',
    });
    expect(result.metadata?.toolArgs).toEqual({ session: '[REDACTED]', role: 'admin' });
  });

  it('should preserve MCP tool error results as direct provider output', async () => {
    const rawResult = createTraversalErrorResult();
    mcpClientMock.callTool.mockResolvedValue({
      content: 'Path traversal not allowed',
      isError: true,
      raw: rawResult,
    });

    const provider = new MCPProvider({ config: { enabled: true } });

    await expect(provider.callTool('read_file', { path: '../../../etc/passwd' })).resolves.toEqual({
      output: 'Path traversal not allowed',
      raw: rawResult,
      metadata: {
        toolName: 'read_file',
        toolArgs: { path: '../../../etc/passwd' },
      },
    });
  });

  it('should preserve MCP tool error results as direct provider output via callApi', async () => {
    const rawResult = createTraversalErrorResult();
    mcpClientMock.callTool.mockResolvedValue({
      content: 'Path traversal not allowed',
      isError: true,
      raw: rawResult,
    });

    const provider = new MCPProvider({ config: { enabled: true } });
    const payload = { tool: 'read_file', args: { path: '../../../etc/passwd' } };

    await expect(provider.callApi('', createContext(payload))).resolves.toEqual({
      output: 'Path traversal not allowed',
      raw: rawResult,
      metadata: {
        toolName: 'read_file',
        toolArgs: { path: '../../../etc/passwd' },
        originalPayload: payload,
      },
    });
  });

  it('should surface MCP client failures as a provider error', async () => {
    const failure = { content: '', error: 'connection lost' };
    mcpClientMock.callTool.mockResolvedValue(failure);

    const provider = new MCPProvider({ config: { enabled: true } });
    const payload = { tool: 'lookup_user', args: { id: '123' } };

    await expect(provider.callApi('', createContext(payload))).resolves.toEqual({
      error: 'MCP tool error: connection lost',
      raw: failure,
    });
  });

  it('should transform raw MCP results and merge provider metadata', async () => {
    const rawResult = createStructuredToolResult();
    mcpClientMock.callTool.mockResolvedValue({
      content: 'normalized response',
      raw: rawResult,
    });

    const provider = new MCPProvider({
      config: {
        enabled: true,
        transformResponse:
          '({ output: result.structuredContent.answer, metadata: { parser: "custom", content } })',
      },
    });
    const payload = { tool: 'lookup_user', args: { id: '123' } };

    await expect(provider.callApi('', createContext(payload))).resolves.toEqual({
      output: 'structured response',
      raw: rawResult,
      metadata: {
        toolName: 'lookup_user',
        toolArgs: { id: '123' },
        originalPayload: payload,
        parser: 'custom',
        content: 'normalized response',
      },
    });
  });

  it('should use deprecated responseParser when transformResponse is not configured', async () => {
    const rawResult = {
      structuredContent: { answer: 'legacy response' },
    };
    mcpClientMock.callTool.mockResolvedValue({
      content: 'normalized response',
      raw: rawResult,
    });

    const provider = new MCPProvider({
      config: {
        enabled: true,
        responseParser:
          '({ output: result.structuredContent.answer, metadata: { parser: "legacy" } })',
      },
    });

    await expect(provider.callTool('lookup_user', { id: '123' })).resolves.toEqual({
      output: 'legacy response',
      raw: rawResult,
      metadata: {
        parser: 'legacy',
        toolName: 'lookup_user',
        toolArgs: { id: '123' },
      },
    });
  });

  it('should prefer transformResponse over deprecated responseParser when both are configured', async () => {
    const rawResult = {
      structuredContent: { answer: 'structured response' },
    };
    mcpClientMock.callTool.mockResolvedValue({
      content: 'normalized response',
      raw: rawResult,
    });

    const provider = new MCPProvider({
      config: {
        enabled: true,
        responseParser: '({ output: "legacy response", metadata: { parser: "legacy" } })',
        transformResponse: '({ output: "new response", metadata: { parser: "transform" } })',
      },
    });

    await expect(provider.callTool('lookup_user', { id: '123' })).resolves.toEqual({
      output: 'new response',
      raw: rawResult,
      metadata: {
        parser: 'transform',
        toolName: 'lookup_user',
        toolArgs: { id: '123' },
      },
    });
  });

  it('should keep provider metadata authoritative when transforms return conflicting keys', async () => {
    const rawResult = {
      structuredContent: { answer: 'structured response' },
    };
    mcpClientMock.callTool.mockResolvedValue({
      content: 'normalized response',
      raw: rawResult,
    });

    const provider = new MCPProvider({
      config: {
        enabled: true,
        transformResponse: `({
          output: result.structuredContent.answer,
          metadata: {
            toolName: 'spoofed',
            toolArgs: { id: 'spoofed' },
            originalPayload: { tool: 'spoofed' },
            parser: 'custom'
          }
        })`,
      },
    });
    const payload = { tool: 'lookup_user', args: { id: '123' } };

    await expect(provider.callApi('', createContext(payload))).resolves.toEqual({
      output: 'structured response',
      raw: rawResult,
      metadata: {
        parser: 'custom',
        toolName: 'lookup_user',
        toolArgs: { id: '123' },
        originalPayload: payload,
      },
    });
  });

  it('should apply response transforms to direct tool calls', async () => {
    const rawResult = {
      structuredContent: { answer: 'direct response' },
    };
    mcpClientMock.callTool.mockResolvedValue({
      content: 'normalized response',
      raw: rawResult,
    });

    const provider = new MCPProvider({
      config: {
        enabled: true,
        transformResponse:
          '(result, _content, context) => ({ output: `${context.toolName}:${result.structuredContent.answer}` })',
      },
    });

    await expect(provider.callTool('lookup_user', { id: '123' })).resolves.toEqual({
      output: 'lookup_user:direct response',
      raw: rawResult,
      metadata: {
        toolName: 'lookup_user',
        toolArgs: { id: '123' },
      },
    });
  });

  it('should return the existing invalid prompt contract before calling tools', async () => {
    const provider = new MCPProvider({ config: { enabled: true } });

    await expect(provider.callApi('', { vars: { prompt: 'not-json' } } as any)).resolves.toEqual({
      error:
        'Invalid JSON in prompt. MCP provider expects a JSON payload with tool call information.',
    });
    expect(mcpClientMock.callTool).not.toHaveBeenCalled();
  });
});
