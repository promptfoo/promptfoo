# config-websockets/streaming/server (Loopback WebSocket Server)

The server listens on `127.0.0.1:3300`. Each message you submit can trigger a paid request to OpenAI's Responses API. Starting the server is free.

## Run the checked-in server

Use the [source checkout](../../../README.md#run-the-checked-in-version). The example packaged with promptfoo 0.126.0 predates the loopback and authentication changes.

Set `OPENAI_API_KEY` in the server terminal through your secret manager. From the repository root, install the dependencies, generate a temporary token, and start the server.

```bash
cd examples/config-websockets/streaming/server
npm install
export WS_DEMO_TOKEN="$(openssl rand -hex 24)"
npm start
```

In a second terminal, set `WS_DEMO_TOKEN` to the same value through a secure local channel. Run the evaluation from the repository root.

```bash
npm run local -- eval -c examples/config-websockets/streaming/promptfooconfig.yaml --no-share --no-write --no-cache
```

## Connection and data handling

The server rejects requests with a browser Origin header, an unexpected Host header, or an invalid bearer token. The token must be at least 24 characters long. Keep it out of browser scripts and version control. Evaluation configurations and exports can include the Authorization header.

`/ws` returns the completed text. `/ws-stream` sends incremental events. The server limits frame and input sizes. Run it only on a trusted machine. OpenAI receives the input, and client applications may retain the response.
