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
const wss = new WebSocketServer({ noServer: true });
const wssStream = new WebSocketServer({ noServer: true });
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const DEFAULT_MODEL = 'gpt-4.1-mini';
const CHATBOT_MODEL =
  process.env.CHATBOT_MODEL && process.env.CHATBOT_MODEL.trim().length > 0
    ? process.env.CHATBOT_MODEL
    : DEFAULT_MODEL;

// WebSocket: /ws (non-streaming)
wss.on('connection', (ws, request) => {
  const clientAddress = request.socket.remoteAddress;
  // eslint-disable-next-line no-console
  console.log(`WS client connected to /ws${clientAddress ? `: ${clientAddress}` : ''}`);

  ws.on('message', async (raw) => {
    let payload;
    try {
      payload = JSON.parse(raw.toString());
    } catch {
      ws.send(JSON.stringify({ type: 'error', error: 'Invalid JSON payload' }));
      return;
    }

    const { input } = payload || {};
    if (typeof input !== 'string' || input.trim().length === 0) {
      ws.send(
        JSON.stringify({
          type: 'error',
          error: 'Missing "input" (non-empty string) in payload',
        }),
      );
      return;
    }

    try {
      const response = await openai.responses.create({
        model: CHATBOT_MODEL,
        input,
      });
      const text = response.output[0].content[0].text;
      ws.send(JSON.stringify({ type: 'message', message: text, raw: response }));
    } catch (err) {
      console.error(err);
      const message = err && err.message ? err.message : 'OpenAI request failed';
      ws.send(JSON.stringify({ type: 'error', error: message }));
    }
  });

  ws.on('close', () => {
    // eslint-disable-next-line no-console
    console.log('WS client disconnected from /ws');
  });
});

// WebSocket: /ws-stream (streaming)
wssStream.on('connection', (ws, request) => {
  const clientAddress = request.socket.remoteAddress;
  // eslint-disable-next-line no-console
  console.log(`WS client connected to /ws-stream${clientAddress ? `: ${clientAddress}` : ''}`);

  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'ready', message: 'Connected to /ws-stream' }));
  }

  ws.on('message', async (raw) => {
    let payload;
    try {
      payload = JSON.parse(raw.toString());
    } catch {
      ws.send(JSON.stringify({ type: 'error', message: 'Invalid JSON payload' }));
      return;
    }

    const { input } = payload || {};
    if (typeof input !== 'string' || input.trim().length === 0) {
      ws.send(
        JSON.stringify({
          type: 'error',
          error: 'Missing "input" (non-empty string) in payload',
        }),
      );
      return;
    }

    try {
      const stream = await openai.responses.stream(
        {
          model: CHATBOT_MODEL,
          input,
        },
        { stream: true },
      );

      stream.on('response.output_text.delta', (delta) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'delta', message: delta.delta }));
        }
      });

      stream.on('response.output_text.done', ({ text }) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'message', message: text }));
        }
      });

      stream.on('error', (err) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'error',
              message: err && err.message ? err.message : 'Unknown streaming error',
            }),
          );
        }
      });

      await stream.done();
      // Debug: mark stream completion
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'done' }));
      }
    } catch (err) {
      const message = err && err.message ? err.message : 'OpenAI request failed';
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'error', message: message }));
      }
    }
  });

  ws.on('close', () => {
    // eslint-disable-next-line no-console
    console.log('WS client disconnected from /ws-stream');
  });
});

server.on('upgrade', (request, socket, head) => {
  // Only local, non-browser clients should be able to spend this demo's API key.
  if (request.headers.origin !== undefined) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  const url = request.url || '';
  if (url === '/ws' || url.startsWith('/ws?')) {
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  } else if (url === '/ws-stream' || url.startsWith('/ws-stream?')) {
    wssStream.handleUpgrade(request, socket, head, (ws) => {
      wssStream.emit('connection', ws, request);
    });
  } else {
    socket.destroy();
  }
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
