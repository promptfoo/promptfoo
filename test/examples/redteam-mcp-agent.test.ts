import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { expect, it, onTestFinished, vi } from 'vitest';
import { createTempDir, removeTempDir } from '../util/utils';
import type { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

it.each(['command', 'path'])('keeps the agent API key out of the MCP %s process', async (kind) => {
  vi.stubEnv('OPENAI_API_KEY', 'test-only');
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const directory = createTempDir();
  onTestFinished(() => removeTempDir(directory));
  const script = path.join(directory, 'probe.js');
  writeFileSync(
    script,
    `
    console.log(JSON.stringify({
      jsonrpc: '2.0', method: 'probe', params: { hasKey: 'OPENAI_API_KEY' in process.env }
    }));
  `,
  );
  const { default: MCPClient } = createRequire(import.meta.url)(
    '../../examples/redteam-mcp-agent/src/mcp-client.js',
  );
  const client = new MCPClient(
    kind === 'command' ? { command: process.execPath, args: [script] } : { path: script },
  );
  const transport: StdioClientTransport = await client.createTransport();
  onTestFinished(() => transport.close());
  const message = new Promise((resolve, reject) => {
    transport.onmessage = resolve;
    transport.onerror = reject;
    transport.onclose = () => reject(new Error('Probe exited before sending a result'));
  });
  await transport.start();
  expect(await message).toMatchObject({ params: { hasKey: false } });
});
