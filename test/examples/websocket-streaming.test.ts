import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket } from 'ws';
import { parse } from 'yaml';
import { createStreamResponse } from '../../src/providers/websocket';
import { listen } from '../providers/http/receiver';

const require = createRequire(import.meta.url);

async function oversized(url: string, authorization?: string) {
  const socket = new WebSocket(url, authorization ? { headers: { authorization } } : {});
  await once(socket, 'open');
  socket.send('x'.repeat(16 * 1024 + 1));
  const [code] = await once(socket, 'close');
  expect(code).toBe(1009);
}

it('limits basic demo frames without crashing the server', async () => {
  const { server } = require('../../examples/config-websockets/basic/test-server/server.js');
  await oversized(await listen(server));
});

it('only spends the API key for authenticated loopback requests', async () => {
  const token = 'synthetic-local-websocket-token';
  const authorization = `Bearer ${token}`;
  vi.stubEnv('OPENAI_API_KEY', 'test-key');
  vi.stubEnv('WS_DEMO_TOKEN', token);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  const model = vi.fn(async () =>
    Response.json({
      object: 'response',
      status: 'completed',
      output: [
        { type: 'reasoning', summary: [] },
        { type: 'message', content: [{ type: 'output_text', text: 'hello' }] },
      ],
    }),
  );
  const health = globalThis.fetch;
  vi.stubGlobal('fetch', model);
  const { server } = require('../../examples/config-websockets/streaming/server/server.js');
  const url = await listen(server);
  expect(await (await health(`${url}/health`)).json()).toEqual({ status: 'ok' });
  for (const route of ['/ws', '/ws-stream']) {
    const denied: Record<string, string>[] = [
      {},
      { authorization: `Bearer ${'x'.repeat(token.length)}` },
      { authorization, origin: 'https://example.org' },
      { authorization, host: 'example.org' },
    ];
    for (const headers of denied) {
      const socket = new WebSocket(url + route, { headers });
      await expect(once(socket, 'open')).rejects.toThrow('403');
    }
    await oversized(url + route, authorization);
  }
  expect(model).not.toHaveBeenCalled();
  const client = new WebSocket(`${url}/ws`, { headers: { authorization } });
  await once(client, 'open');
  client.send(JSON.stringify({ input: 'test' }));
  client.send(JSON.stringify({ input: 'duplicate' }));
  const [message] = await once(client, 'message');
  expect(JSON.parse(message.toString())).toEqual({ type: 'message', message: 'hello' });
  client.close();
  await once(client, 'close');
  expect(model).toHaveBeenCalledOnce();

  model.mockResolvedValueOnce(
    Response.json({ error: { message: 'Private error' } }, { status: 400 }),
  );
  const stream = new WebSocket(`${url}/ws-stream`, { headers: { authorization } });
  const [ready] = await once(stream, 'message');
  expect(JSON.parse(ready.toString())).toEqual({ type: 'ready' });
  const replies: unknown[] = [];
  stream.on('message', (data) => replies.push(JSON.parse(data.toString())));
  stream.send(JSON.stringify({ input: 'test' }));
  await once(stream, 'message');
  stream.close();
  await once(stream, 'close');
  expect(replies).toEqual([{ type: 'error', error: 'Request failed' }]);
  expect(model).toHaveBeenCalledTimes(2);
});

it('waits for stream completion and discards text on error', async () => {
  const file = new URL(
    '../../examples/config-websockets/streaming/promptfooconfig.yaml',
    import.meta.url,
  );
  const config = parse(readFileSync(file, 'utf8'));
  const receive = await createStreamResponse(config.providers[0].config.streamResponse);
  const frame = (type: string) => ({ data: JSON.stringify({ type, message: 'hello' }) });
  const [partial, done] = receive({}, frame('message'), undefined);
  expect(done).toBe(false);
  expect(receive(partial, frame('error'), undefined)).toEqual([
    { error: 'Streaming request failed' },
    true,
  ]);
  expect(receive(partial, frame('done'), undefined)).toEqual([{ output: 'hello' }, true]);
});
