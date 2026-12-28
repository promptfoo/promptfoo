import { once } from 'node:events';
import { createRequire } from 'node:module';

import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket } from 'ws';
import { listen, receiveHttp } from '../providers/http/receiver';

it('serves local WebSocket clients but rejects browser upgrades before spending the API key', async () => {
  const model = await receiveHttp((_, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        object: 'response',
        output: [
          { type: 'reasoning', summary: [] },
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] },
        ],
      }),
    );
  });
  vi.stubEnv('OPENAI_API_KEY', 'test-key');
  vi.stubEnv('OPENAI_BASE_URL', model.origin);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const { server } = createRequire(import.meta.url)(
    '../../examples/config-websockets/streaming/server/server.js',
  );
  const url = await listen(server);
  expect(await (await fetch(`${url}/health`)).json()).toEqual({ status: 'ok' });
  const browser = new WebSocket(`${url}/ws-stream`, { origin: 'https://example.org' });
  await expect(once(browser, 'open')).rejects.toThrow('403');
  const client = new WebSocket(`${url}/ws`);
  await once(client, 'open');
  client.send(JSON.stringify({ input: 'test' }));
  const [message] = await once(client, 'message');
  expect(JSON.parse(message.toString())).toMatchObject({ type: 'message', message: 'hello' });
  expect(model.requests).toHaveLength(1);
  client.close();
  await once(client, 'close');
});
