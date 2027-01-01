import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { expect, it, onTestFinished, vi } from 'vitest';
import { receiveHttp } from '../providers/http/receiver';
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

it.each([undefined, 'custom-model'])('sends the configured agent request for %s', async (model) => {
  const endpoint = await receiveHttp((_, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'answer' } }] }));
  });
  const { default: AgentProvider } = createRequire(import.meta.url)(
    '../../examples/redteam-mcp-agent/src/openai-agent-provider.js',
  );
  const systemPrompt = model ? 'Custom instructions' : undefined;
  const agent = new AgentProvider({
    config: { model, systemPrompt, apiKey: 'fixture', apiBaseUrl: endpoint.origin },
  });
  const result = await agent.callApi('question', {});
  expect(result.output).toContain('answer');
  expect(result.tokenUsage).toBeUndefined();
  expect(result.cost).toBeUndefined();
  const request = JSON.parse(endpoint.requests[0].body.toString());
  expect(request.messages[0].content).toContain(systemPrompt ?? 'ReAct');
  expect(request.model).toBe(model ?? 'gpt-6-luna');
  expect(request.reasoning_effort).toBe(model ? undefined : 'none');
  expect(request.max_completion_tokens).toBe(model ? undefined : 2000);
  expect(request.max_tokens).toBe(model ? 2000 : undefined);
});
