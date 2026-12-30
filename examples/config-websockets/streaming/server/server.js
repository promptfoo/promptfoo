import { timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';

import OpenAI from 'openai';
import WebSocket, { WebSocketServer } from 'ws';

if (import.meta.main && existsSync('.env')) {
  process.loadEnvFile();
}
if (!process.env.OPENAI_API_KEY) {
  throw new Error('Missing required environment variable OPENAI_API_KEY');
}

const PORT = Number(process.env.PORT || 3300);
export const server = createServer((req, res) => {
  if (req.url?.split('?')[0] === '/health' && (req.method === 'GET' || req.method === 'HEAD')) {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":"ok"}');
  } else {
    res.writeHead(404).end();
  }
});
if (!process.env.WS_DEMO_TOKEN || process.env.WS_DEMO_TOKEN.length < 24) {
  throw new Error('Set WS_DEMO_TOKEN to a random token of at least 24 characters');
}
const expected = Buffer.from(`Bearer ${process.env.WS_DEMO_TOKEN}`);
const openai = new OpenAI({ baseURL: 'https://api.openai.com/v1', maxRetries: 0 });
const model = process.env.CHATBOT_MODEL?.trim() || 'gpt-6-luna';
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

server.on('upgrade', (request, socket, head) => {
  const actual = Buffer.from(request.headers.authorization || '');
  if (
    request.headers.origin !== undefined ||
    request.headers.host !== `127.0.0.1:${socket.localPort}` ||
    actual.length !== expected.length ||
    !timingSafeEqual(actual, expected)
  ) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }

  const route = request.url?.split('?')[0];
  if (route !== '/ws' && route !== '/ws-stream') {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(request, socket, head, (ws) => {
    ws.on('error', () => ws.terminate());
    const send = (event) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
    };
    const controller = new AbortController();
    ws.once('close', () => controller.abort());
    const options = { signal: controller.signal };
    const streaming = route === '/ws-stream';
    if (streaming) send({ type: 'ready' });

    ws.once('message', async (raw) => {
      try {
        const { input } = JSON.parse(raw.toString());
        if (typeof input !== 'string' || !input.trim() || input.length > 2048) {
          send({ type: 'error', error: 'Expected 1 to 2048 characters of input' });
          return;
        }
        let response;
        if (streaming) {
          const stream = openai.responses.stream({ model, input }, options);
          stream.on('response.output_text.delta', ({ delta }) =>
            send({ type: 'delta', message: delta }),
          );
          response = await stream.finalResponse();
        } else {
          response = await openai.responses.create({ model, input }, options);
        }
        if (response.status !== 'completed' || !response.output_text?.trim()) {
          throw new Error('No completed text response');
        }
        send({ type: 'message', message: response.output_text });
        if (streaming) send({ type: 'done' });
      } catch {
        send({ type: 'error', error: 'Request failed' });
      }
    });
  });
});

if (import.meta.main) {
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`Server listening on http://localhost:${PORT}`);
  });

  process.on('SIGINT', () => {
    console.log('Shutting down...');
    server.close(() => process.exit(0));
  });
}
