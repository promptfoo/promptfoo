import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mcpCommand } from '../../../src/commands/mcp';
import logger from '../../../src/logger';
import * as importErrors from '../../../src/util/packageImportErrors';
import { mockProcessEnv } from '../../util/utils';

vi.mock('../../../src/telemetry');

const sdk = '@modelcontextprotocol/sdk/server/mcp.js';
async function invoke(...args: string[]) {
  const program = new Command();
  mcpCommand(program);
  await program.parseAsync(['mcp', ...args], { from: 'user' });
  expect(process.exitCode).toBe(1);
}

describe('MCP startup diagnostics', () => {
  beforeEach(() => {
    const saved = process.exitCode;
    const restore = mockProcessEnv({ MCP_TRANSPORT: undefined });
    process.exitCode = undefined;
    vi.spyOn(logger, 'error');
    return () => {
      process.exitCode = saved;
      restore();
    };
  });
  afterEach(() => {
    vi.doUnmock(sdk);
    vi.restoreAllMocks();
  });

  it.each([
    ['--transport', 'invalid', 'Invalid transport type: invalid'],
    ['--port', 'abc', 'Invalid port number: abc'],
    ['--port', '0', 'Port must be an integer between 1 and 65535'],
  ])('rejects %s %s', async (flag, value, error) => {
    await invoke(flag, value);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(error));
  });

  it.each(['http', 'stdio'])('explains how to install the SDK for %s', async (mode) => {
    const classify = importErrors.isMissingPackageImportError;
    // Vitest wraps exceptions from mock factories with the original as the cause.
    vi.spyOn(importErrors, 'isMissingPackageImportError').mockImplementation((err, pkg) =>
      classify(err instanceof Error ? (err.cause ?? err) : err, pkg),
    );
    const transport = logger.transports[0];
    const saved = transport.silent;
    transport.silent = false;
    let muted: boolean | undefined;
    vi.doMock(sdk, () => {
      muted = transport.silent;
      throw new Error("Cannot find package '@modelcontextprotocol/sdk'");
    });
    try {
      await invoke('--transport', mode);
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('npm install @modelcontextprotocol/sdk'),
      );
      expect(muted).toBe(false);
      expect(transport.silent).toBe(false);
    } finally {
      transport.silent = saved;
    }
  });

  it('restores the console before reporting stdio startup failure', async () => {
    const transport = logger.transports[0];
    const saved = transport.silent;
    transport.silent = false;
    let muted: boolean | undefined;
    vi.doMock(sdk, () => ({
      McpServer: class {
        constructor() {
          muted = transport.silent;
          throw new Error('initialization failed');
        }
      },
    }));
    try {
      await invoke('--transport', 'stdio');
      expect(muted).toBe(true);
      expect(transport.silent).toBe(false);
      expect(logger.error).toHaveBeenCalledWith(
        'Failed to start MCP server: initialization failed',
      );
    } finally {
      transport.silent = saved;
    }
  });
});
