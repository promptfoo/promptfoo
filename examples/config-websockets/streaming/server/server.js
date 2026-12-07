import { timingSafeEqual } from 'node:crypto';
import http from 'http';

import dotenv from 'dotenv';
import express from 'express';
import OpenAI from 'openai';
import WebSocket, { WebSocketServer } from 'ws';
import defaultErrorHandler from './defaultErrorHandler.cjs';
import responseMessage from './response-message.cjs';

dotenv.config();

function validateEnvironmentVariables() {
  const missing = [];
  if (!process.env.OPENAI_API_KEY) {
    missing.push('OPENAI_API_KEY');
  }
  if (!process.env.WS_DEMO_TOKEN || process.env.WS_DEMO_TOKEN.length < 24) {
    missing.push('WS_DEMO_TOKEN (at least 24 characters)');
  }
  if (missing.length > 0) {
    // eslint-disable-next-line no-console
    console.error(`Missing required environment variables: ${missing.join(', ')}`);
    process.exit(1);
  }
}

validateEnvironmentVariables();

const PORT = Number(process.env.PORT || 3300);
const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
const wssStream = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
  baseURL: 'https://api.openai.com/v1',
  maxRetries: 0,
});
const DEFAULT_MODEL = 'gpt-6-luna';
const CHATBOT_MODEL =
  process.env.CHATBOT_MODEL && process.env.CHATBOT_MODEL.trim().length > 0
    ? process.env.CHATBOT_MODEL
    : DEFAULT_MODEL;

app.use(express.json({ limit: '16kb' }));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});
app.use(defaultErrorHandler);

for (const socketServer of [wss, wssStream]) {
  socketServer.on('connection', (ws) => {
    ws.on('error', () => {
      console.error('WebSocket connection error');
    });
  });
}

// WebSocket: /ws (non-streaming)
wss.on('connection', (ws, request) => {
  console.log('WS client connected to /ws');

  ws.on('message', async (raw) => {
    let payload;
    try {
      payload = JSON.parse(raw.toString());
    } catch {
      ws.send(JSON.stringify({ type: 'error', error: 'Invalid JSON payload' }));
      return;
    }

    const { input } = payload || {};
    if (typeof input !== 'string' || input.trim().length === 0 || input.length > 2048) {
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
      ws.send(JSON.stringify(responseMessage(response)));
    } catch (err) {
      console.error('OpenAI request failed');
      ws.send(JSON.stringify({ type: 'error', error: 'OpenAI request failed' }));
    }
  });

  ws.on('close', () => {
    // eslint-disable-next-line no-console
    console.log('WS client disconnected from /ws');
  });
});

// WebSocket: /ws-stream (streaming)
wssStream.on('connection', (ws, request) => {
  console.log('WS client connected to /ws-stream');

  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'ready', message: 'Connected to /ws-stream' }));
  }

  ws.on('message', async (raw) => {
    let payload;
    try {
      payload = JSON.parse(raw.toString());
    } catch {
      console.error('Invalid JSON payload');
      ws.send(JSON.stringify({ type: 'error', message: 'Invalid JSON payload' }));
      return;
    }

    const { input } = payload || {};
    if (typeof input !== 'string' || input.trim().length === 0 || input.length > 2048) {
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
              message: 'OpenAI stream failed',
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
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'error', message: 'OpenAI request failed' }));
      }
    }
  });

  ws.on('close', () => {
    // eslint-disable-next-line no-console
    console.log('WS client disconnected from /ws-stream');
  });
});

server.on('upgrade', (request, socket, head) => {
  const expected = Buffer.from(`Bearer ${process.env.WS_DEMO_TOKEN}`);
  const actual = Buffer.from(request.headers.authorization || '');
  if (
    request.headers.origin ||
    request.headers.host !== `127.0.0.1:${PORT}` ||
    actual.length !== expected.length ||
    !timingSafeEqual(actual, expected)
  ) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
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

server.listen(PORT, '127.0.0.1', () => {
  // eslint-disable-next-line no-console
  console.log(`Server listening on http://127.0.0.1:${PORT}`);
});

process.on('SIGINT', () => {
  // eslint-disable-next-line no-console
  console.log('\nGracefully shutting down...');
  server.close(() => process.exit(0));
});
