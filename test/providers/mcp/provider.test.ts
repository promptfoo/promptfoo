import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../../src/cliState';
import logger from '../../../src/logger';
import { loadApiProvider } from '../../../src/providers';
import { MCPProvider } from '../../../src/providers/mcp';
import { providerRegistry } from '../../../src/providers/providerRegistry';
import { createDeferred } from '../../util/utils';
import { connect, lookup, pauseConnection } from './stdio';

import type { MCPConfig } from '../../../src/providers/mcp/types';

const server = { name: 'records', command: 'test-mcp' };
const raw = {
  content: [{ type: 'text', text: 'plain result' }],
  structuredContent: { summary: 42, note: 'structured result' },
};
const content = '[{"type":"text","text":"plain result"}]';

function createProvider(config: MCPConfig = {}) {
  return new MCPProvider({ config: { server, ...config } });
}

function promptContext(prompt: string) {
  return { vars: { prompt }, prompt: { raw: prompt, label: 'MCP' } };
}

beforeEach(() => {
  lookup.mockResolvedValue(raw);
});

afterEach(async () => {
  await providerRegistry.shutdownAll();
  vi.restoreAllMocks();
});

describe('MCPProvider', () => {
  it.each([
    { serverField: 'server', basePath: path.resolve('fixtures/original-config') },
    { serverField: 'servers', basePath: 'fixtures/original-config' },
    { serverField: 'servers', basePath: undefined },
  ])(
    'retains $serverField paths from $basePath across evaluations',
    async ({ serverField, basePath }) => {
      const relativeServer = { path: 'server.js' };
      const absoluteServer = { path: path.resolve('fixtures/absolute-server.py') };
      const config =
        serverField === 'server'
          ? { server: relativeServer }
          : { servers: [relativeServer, absoluteServer] };
      const provider = await loadApiProvider('mcp', { basePath, options: { config } });

      const call = () =>
        providerRegistry.withEvaluation(() =>
          providerRegistry.withProvider(provider, () => provider.callApi('{"tool":"lookup"}')),
        );
      const expected = [[process.execPath, path.resolve(basePath ?? '.', relativeServer.path)]];
      if (serverField === 'servers') {
        expected.push([process.platform === 'win32' ? 'python' : 'python3', absoluteServer.path]);
      }

      for (const scope of [undefined, undefined, 'fixtures/other-config']) {
        connect.mockClear();
        expect(await cliState.withBasePath(scope, call)).toMatchObject({ output: content });
        const commands = connect.mock.calls.map(([params]) => [
          params.command,
          path.resolve(params.cwd ?? '.', params.args![0]),
        ]);
        expect(commands).toEqual(expected);
      }
      expect(lookup).toHaveBeenCalledTimes(3);
      expect(relativeServer.path).toBe('server.js');
    },
  );

  it('reports connected servers during eager startup and clears them on cleanup', async () => {
    connect.mockResolvedValueOnce(undefined);
    const connection = pauseConnection();
    const provider = new MCPProvider({
      config: { servers: [server, { name: 'other', command: 'other-mcp' }] },
    });
    try {
      await connection.started;
      expect(provider.getConnectedServers()).toEqual(['records']);
      connection.resolve();
      await vi.waitFor(() => expect(provider.getConnectedServers()).toEqual(['records', 'other']));
    } finally {
      connection.resolve();
      await provider.cleanup();
    }
    expect(provider.getConnectedServers()).toEqual([]);
  });

  it.each(['callApi', 'callTool'] as const)(
    'does not dispatch %s after cancellation during initialization',
    async (method) => {
      const connection = pauseConnection();
      const provider = createProvider();
      const abort = new AbortController();
      const reason = new Error('initialization cancelled');
      const pending =
        method === 'callApi'
          ? provider.callApi('{"tool":"lookup"}', undefined, { abortSignal: abort.signal })
          : provider.callTool('lookup', {}, abort.signal);
      await connection.started;
      abort.abort(reason);
      connection.resolve();
      await expect(pending).rejects.toBe(reason);
      expect(lookup).not.toHaveBeenCalled();
    },
  );

  it('cancels an active tool on the server and preserves its cause', async () => {
    const started = createDeferred<AbortSignal>();
    const finish = createDeferred<typeof raw>();
    lookup.mockImplementation((_args, signal) => {
      started.resolve(signal);
      return finish.promise;
    });
    const provider = createProvider();
    const abort = new AbortController();
    const reason = new Error('active request cancelled');
    const pending = provider.callApi('{"tool":"lookup"}', undefined, { abortSignal: abort.signal });
    const signal = await started.promise;
    abort.abort(reason);
    finish.resolve(raw);
    await expect(pending).rejects.toBe(reason);
    expect(lookup).toHaveBeenCalledOnce();
    expect(signal.aborted).toBe(true);
  });

  it('sends constructor defaults and context arguments to the tool and reports the original payload', async () => {
    const provider = new MCPProvider({
      config: { server, defaultArgs: { tenant: 'config' } },
      defaultArgs: { tenant: 'acme', role: 'reader' },
    });
    const payload = { tool: 'lookup', args: { id: '123', role: 'writer' } };
    const args = { tenant: 'acme', role: 'writer', id: '123' };
    const result = await provider.callApi(
      '{"tool":"ignored"}',
      promptContext(JSON.stringify(payload)),
    );
    expect(lookup.mock.calls[0][0]).toEqual(args);
    expect(result).toEqual({
      output: content,
      raw,
      metadata: { toolName: 'lookup', toolArgs: args, originalPayload: payload },
    });
  });

  it('keeps secrets available to the tool and transform, redacts metadata and omits values from logs', async () => {
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
    const defaults = {
      sessionToken: 'configured-value',
      custom: 'opaque-custom-value',
      nested: { password: 'nested-value' },
    };
    const args = { apiKey: 'prompt-value', id: '123' };
    const transform = vi.fn(async (result, _content, _context) => result.structuredContent.summary);
    const provider = createProvider({ defaultArgs: defaults, transformResponse: transform });
    const result = await provider.callApi(JSON.stringify({ tool: 'lookup', args }));

    const fullArgs = { ...defaults, ...args };
    expect(lookup.mock.calls[0][0]).toEqual(fullArgs);
    expect(result.output).toBe(42);
    expect(transform).toHaveBeenCalledOnce();
    expect(transform.mock.calls[0][2].toolArgs).toEqual(fullArgs);
    expect(result.metadata).toEqual({
      toolName: 'lookup',
      toolArgs: {
        sessionToken: '[REDACTED]',
        custom: 'opaque-custom-value',
        nested: { password: '[REDACTED]' },
        apiKey: '[REDACTED]',
        id: '123',
      },
      originalPayload: { tool: 'lookup', args: { apiKey: '[REDACTED]', id: '123' } },
    });
    expect(debug).toHaveBeenCalledWith(expect.any(String), {
      toolName: 'lookup',
      argumentNames: expect.arrayContaining(['sessionToken', 'custom', 'nested', 'apiKey', 'id']),
    });
    const logs = JSON.stringify(debug.mock.calls);
    for (const value of [
      defaults.sessionToken,
      defaults.custom,
      defaults.nested.password,
      args.apiKey,
    ]) {
      expect(logs).not.toContain(value);
    }
  });

  it('returns tool-level failures as output for both direct and prompt calls', async () => {
    const failure = {
      content: [{ type: 'text', text: 'Path traversal not allowed' }],
      isError: true,
    };
    lookup.mockRejectedValue(new Error('Path traversal not allowed'));
    const provider = createProvider();
    const args = { path: '../../../etc/passwd' };
    const payload = { tool: 'lookup', args };
    const result = {
      output: '[{"type":"text","text":"Path traversal not allowed"}]',
      raw: failure,
    };
    const metadata = { toolName: 'lookup', toolArgs: args };
    await expect(provider.callTool('lookup', args)).resolves.toEqual({ ...result, metadata });
    await expect(provider.callApi(JSON.stringify(payload))).resolves.toEqual({
      ...result,
      metadata: { ...metadata, originalPayload: payload },
    });
  });

  it('reports the connection closing mid-call as a provider error', async () => {
    lookup.mockImplementation(async (_args, _signal, server) => {
      await server.close();
      return raw;
    });
    const provider = createProvider();
    await expect(provider.callApi('{"tool":"lookup"}')).resolves.toEqual({
      error: expect.stringMatching(/MCP tool error: .*connection closed/i),
      raw: { content: '', error: expect.stringMatching(/connection closed/i) },
    });
  });

  it('merges transform metadata while preserving original tool details', async () => {
    const provider = createProvider({
      transformResponse: `({
        output: result.structuredContent.summary,
        metadata: {content, id: context.toolArgs.id, toolName: 'spoofed', toolArgs: {}, originalPayload: {}}
      })`,
    });
    const payload = { tool: 'lookup', args: { id: '123' } };
    await expect(provider.callApi(JSON.stringify(payload))).resolves.toEqual({
      output: 42,
      raw,
      metadata: {
        content,
        id: '123',
        toolName: 'lookup',
        toolArgs: { id: '123' },
        originalPayload: payload,
      },
    });
  });

  it.each([
    ['the example file', { transformResponse: 'file://examples/simple-mcp/response-parser.js' }],
    ['the legacy parser', { responseParser: 'result.structuredContent.summary' }],
  ] as const)(
    'applies defaults to a direct call and reads structured content with %s',
    async (_name, config) => {
      const provider = createProvider({
        defaultArgs: { session: 'default', role: 'customer' },
        ...config,
      });
      const result = await provider.callTool('lookup', { role: 'admin' });
      expect(lookup.mock.calls[0][0]).toEqual({ session: 'default', role: 'admin' });
      expect(result).toEqual({
        output: 42,
        raw,
        metadata: { toolName: 'lookup', toolArgs: { session: '[REDACTED]', role: 'admin' } },
      });
    },
  );

  it('prefers an async transform with raw, text and context arguments over the legacy parser', async () => {
    const provider = createProvider({
      responseParser: '"legacy"',
      transformResponse:
        'async (result, text, ctx) => ({ summary: result.structuredContent.summary, text, tool: ctx.toolName })',
    });
    const response = await provider.callTool('lookup', {});
    expect(response.output).toEqual({
      summary: 42,
      text: content,
      tool: 'lookup',
    });
  });

  it.each([
    ['expression', 'result.missing.value'],
    ['function expression', '() => { throw new Error("transform failed") }'],
    [
      'callback',
      () => {
        throw new Error('transform failed');
      },
    ],
  ] as const)('omits tool data when a transform %s fails', async (_source, transformResponse) => {
    const log = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const provider = createProvider({ transformResponse });
    const error = await provider
      .callTool('lookup', { sessionToken: 'private-token' })
      .catch((err) => err);
    expect(error).toBeInstanceOf(Error);
    if (typeof transformResponse === 'string') {
      expect(error.message).toContain('Failed to transform MCP response');
    }
    const logs = JSON.stringify(log.mock.calls);
    expect(logs).toContain('lookup');
    for (const secret of ['plain result', 'structured result', 'private-token']) {
      expect(String(error)).not.toContain(secret);
      expect(logs).not.toContain(secret);
    }
  });

  it('rejects invalid JSON before calling tools', async () => {
    const provider = createProvider();
    await expect(provider.callApi('', promptContext('not-json'))).resolves.toEqual({
      error:
        'Invalid JSON in prompt. MCP provider expects a JSON payload with tool call information.',
    });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('parses stringified tool arguments instead of dropping them', async () => {
    const provider = createProvider();
    const payload = { name: 'lookup', arguments: '{"id":"123","role":"writer"}' };
    const result = await provider.callApi(
      '{"tool":"ignored"}',
      promptContext(JSON.stringify(payload)),
    );

    expect(lookup.mock.calls[0][0]).toEqual({ id: '123', role: 'writer' });
    expect(result).toEqual({
      output: content,
      raw,
      metadata: {
        toolName: 'lookup',
        toolArgs: { id: '123', role: 'writer' },
        originalPayload: payload,
      },
    });
  });

  it.each(['{not-json', '[]', 'null', 'false', '"text"'])(
    'rejects invalid tool arguments %s before dispatch',
    async (args) => {
      const provider = createProvider();
      await expect(
        provider.callApi('', promptContext(JSON.stringify({ tool: 'lookup', args }))),
      ).resolves.toEqual({
        error: 'MCP provider tool arguments must be a JSON object or a JSON object string.',
      });
      expect(lookup).not.toHaveBeenCalled();
    },
  );

  it.each([
    { args: '', expected: 'requested' },
    { args: '  ', expected: 'requested' },
    { args: undefined, expected: 'requested' },
    { args: { id: 'first' }, expected: 'first' },
  ])('uses the first nonblank alias when args is $args', async ({ args, expected }) => {
    const provider = createProvider({ defaultArgs: { id: 'default' } });
    await provider.callApi(
      JSON.stringify({ tool: 'lookup', args, arguments: { id: 'requested' } }),
    );
    expect(lookup.mock.calls[0][0]).toEqual({ id: expected });
  });

  it('does not skip malformed arguments for a later alias', async () => {
    const result = await createProvider().callApi(
      JSON.stringify({ tool: 'lookup', args: null, params: { id: 'other' } }),
    );
    expect(result.error).toContain('tool arguments');
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each(['args', 'arguments', 'params', 'parameters'])(
    'does not dispatch an explicit null %s with default arguments',
    async (key) => {
      const payload = { tool: 'lookup', [key]: null };
      const result = await createProvider({ defaultArgs: { id: 'default' } }).callApi(
        JSON.stringify(payload),
      );
      expect(result.error).toContain('tool arguments');
      expect(lookup).not.toHaveBeenCalled();
    },
  );

  it('accepts an object prompt variable as the tool call payload', async () => {
    const provider = createProvider();
    const payload = { tool: 'lookup', args: { id: '123' } };
    const result = await provider.callApi('{"tool":"ignored"}', {
      vars: { prompt: payload },
      prompt: { raw: '{"tool":"ignored"}', label: 'MCP' },
    });

    expect(lookup.mock.calls[0][0]).toEqual({ id: '123' });
    expect(result).toEqual({
      output: content,
      raw,
      metadata: { toolName: 'lookup', toolArgs: { id: '123' }, originalPayload: payload },
    });
  });
});
