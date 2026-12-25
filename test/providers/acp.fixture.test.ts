import { readFileSync } from 'node:fs';
import path from 'node:path';

import { expect, it, onTestFinished, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import { AcpProvider } from '../../src/providers/acp';
import { createAgentWorkspaceForConfig } from '../../src/providers/agentWorkspace';
import { loadApiProvider } from '../../src/providers/index';
import { createTempDir, removeTempDir } from '../util/utils';

import type { CallApiContextParams } from '../../src/types/index';

// A local JSON-RPC peer exercises the SDK and real process pipes without credentials or tools.
const command = [
  process.execPath,
  '-e',
  `
  const send = data => console.log(JSON.stringify({jsonrpc: '2.0', ...data}));
  const update = update => send({method: 'session/update', params: {sessionId: 'test', update}});
  require('node:readline').createInterface(process.stdin).on('line', line => {
    const {id, method, params} = JSON.parse(line);
    if (method === 'initialize') {
      send({id, result: {protocolVersion: 1}});
    } else if (method === 'session/new') {
      send({id, result: {sessionId: 'test'}});
    } else if (method === 'session/set_config_option') {
      send({id, error: {code: -32602, message: 'Unsupported model'}});
    } else if (method === 'session/prompt') {
      const text = process.env.OPENAI_API_KEY === 'fixture' && !process.env.SUITE_ONLY
        ? 'scoped' : 'partial';
      update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text}});
      update({sessionUpdate: 'tool_call', toolCallId: 'one', title: 'read', status: 'completed'});
      if (params.prompt[0].text === 'hang') {
        process.on('SIGTERM', () => {});
        require('node:fs').writeFileSync('pid', String(process.pid));
      } else {
        send({id, result: {stopReason: 'end_turn'}});
      }
    }
  });
`,
];

function workspace() {
  const dir = createTempDir('acp-');
  onTestFinished(() => removeTempDir(dir));
  return dir;
}

it('uses only explicit provider overrides and honors cache bypass', async () => {
  const provider = await loadApiProvider('acp', {
    env: { SUITE_ONLY: 'private' },
    options: { env: { OPENAI_API_KEY: 'fixture' }, config: { command, working_dir: workspace() } },
  });
  await withCacheEnabled(true, async () => {
    expect(await provider.callApi('hello')).toMatchObject({ output: 'scoped' });
    expect(await provider.callApi('hello')).toMatchObject({ output: 'scoped', cached: true });
    const refresh = await provider.callApi('hello', { bustCache: true } as CallApiContextParams);
    expect(refresh.cached).not.toBe(true);
    expect(refresh.output).toBe('scoped');
  });
});

it('uses the managed workspace and refuses a row that would bypass isolation', async () => {
  const config = { command, working_dir: workspace(), copy_working_dir: true };
  const provider = new AcpProvider({ config });
  const attempted = { prompt: { config: { copy_working_dir: false } } } as CallApiContextParams;
  expect((await provider.callApi('hello', attempted)).error).toContain('copy_working_dir');
  const copy = await createAgentWorkspaceForConfig(config);
  try {
    const context = { prompt: { config: { working_dir: copy!.dir } } } as CallApiContextParams;
    expect(await provider.callApi('hello', context)).toMatchObject({ output: 'partial' });
  } finally {
    await copy!.remove();
  }
});

it('fails closed if a model cannot be selected', async () => {
  const provider = new AcpProvider({ config: { command, working_dir: workspace(), model: 'bad' } });
  expect((await provider.callApi('hello')).error).toContain('rejected the configured model');
});

it.each(['timeout', 'shutdown'])('awaits a stubborn agent on %s', async (reason) => {
  const dir = workspace();
  const provider = new AcpProvider({
    config: { command, working_dir: dir, timeout: reason === 'timeout' ? 3 : 10 },
  });
  try {
    const call = provider.callApi('hang');
    const pid = await vi.waitFor(
      () => {
        const value = Number(readFileSync(path.join(dir, 'pid'), 'utf8'));
        expect(value).toBeGreaterThan(0);
        return value;
      },
      { timeout: 5000 },
    );
    if (reason === 'shutdown') {
      await provider.shutdown();
      expect(() => process.kill(pid, 0)).toThrow();
    }
    const result = await call;
    expect(result.metadata?.stopReason).toBe(reason === 'timeout' ? 'timeout' : 'aborted');
    if (reason === 'timeout') {
      expect(result.output).toBe('partial');
      expect(result.metadata?.toolCalls).toMatchObject([{ name: 'read', id: 'one' }]);
    }
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    await provider.shutdown();
  }
});
