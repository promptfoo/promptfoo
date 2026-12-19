# config-websockets/streaming/server (OpenAI WebSocket Server)

This Node.js server provides two WebSocket endpoints for the OpenAI Responses API. It listens on the IPv4 loopback interface and rejects browser connections. Local programs can send requests using your API key.

## Requirements

- A [supported Node.js version](https://www.promptfoo.dev/docs/installation/#nodejs-runtime-support)
- An OpenAI API key

## Setup

1. Install dependencies:

```bash
npm install
```

2. Set `OPENAI_API_KEY` in your shell or in a local `.env` file.

3. Start the server (defaults to port 3300):

```bash
npm start
```

Use Node's built-in watch mode for automatic restarts:

```bash
npm run dev
```

## HTTP

- Health check: `GET /health` → `{ "status": "ok" }`

## Real-time (WebSocket)

Two WebSocket upgrade paths are provided:

- `/ws` — non-streaming. Emits a single `message` when the OpenAI request completes.
- `/ws-stream` — streaming. Emits incremental `delta` and `message` events, then `done`.

Both endpoints accept the same request payload (model is configured via env):

```json
{ "input": "Hello there!" }
```

Model is read from `CHATBOT_MODEL` env var and defaults to `gpt-4.1-mini`.

### Node.js client examples

Non-streaming (`/ws`):

```js
const ws = new WebSocket('ws://localhost:3300/ws');

ws.onopen = () => {
  ws.send(JSON.stringify({ input: 'Hello there!' }));
};

ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  // msg.type: 'message' | 'error'
  console.log(msg);
};

ws.onerror = (err) => console.error('ws error', err);
```

Streaming (`/ws-stream`):

```js
const ws = new WebSocket('ws://localhost:3300/ws-stream');

ws.onopen = () => {
  ws.send(JSON.stringify({ input: 'Stream this please' }));
};

ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  // msg.type: 'ready' | 'delta' | 'message' | 'done' | 'error'
  if (msg.type === 'delta') process.stdout.write(msg.message || '');
  else console.log(msg);
};

ws.onerror = (err) => console.error('ws error', err);
```

## Notes

- Configure port via `PORT` in `.env`.
- Configure model via `CHATBOT_MODEL` in `.env` (default: `gpt-4.1-mini`).
- Health route is `GET /health`. WebSocket upgrade paths are `/ws` and `/ws-stream`.
