# config-websockets/streaming/server (Loopback WebSocket Server)

This server accepts authorized WebSocket clients on `127.0.0.1:3300` and sends their input to OpenAI's Responses API. Starting the server does not itself make a model request; each submitted input can incur a paid request. The server rejects browser Origin headers and requires an exact loopback Host plus a bearer token of at least 24 characters.

```bash
npx promptfoo@latest init --example config-websockets/streaming
cd config-websockets/streaming/server
npm install
export OPENAI_API_KEY=your-key
export WS_DEMO_TOKEN="$(openssl rand -hex 24)"
npm start
```

In a separate terminal, set `WS_DEMO_TOKEN` to the same value through a secure local channel, then run the parent configuration from its directory with `npx promptfoo@latest eval --no-share --no-write --no-cache`. The token is resolved into an authorization header and may otherwise be retained in configuration or results. Do not put it in a checked-in file or browser script.

`/ws` returns a completed response; `/ws-stream` emits incremental events. Frames and input length are bounded, but this is a local demonstration rather than an isolation boundary for untrusted software on the same host. OpenAI receives the input, and applications consuming the response may retain it.
