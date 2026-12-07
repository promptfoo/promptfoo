# config-websockets/streaming (WebSocket Streaming)

Run one paid OpenAI request through an authenticated loopback WebSocket server. The server forwards the authored prompt to OpenAI; the assertion checks only that the returned text is nonempty. It does not assess translation quality.

The `0.126.0` copy retrieved by `npx promptfoo@latest init --example config-websockets/streaming` predates the checked-in loopback and authentication changes. Do not run that released server as this example. Use the [source checkout](../../README.md#run-the-checked-in-version).

## Run the checked-in fixture

Provide an OpenAI key to the server shell and the same destination-specific `WS_DEMO_TOKEN` of at least 24 characters to both shells through an approved secret mechanism. Do not use a real production credential for the loopback token. The resolved Authorization header can be present in evaluation configuration, so avoid local writes and exports containing it.

In the server shell:

```bash
cd examples/config-websockets/streaming/server
npm install
npm start
```

In a second shell, from the repository root with the same token available:

```bash
npm run local -- eval -c examples/config-websockets/streaming/promptfooconfig.yaml --no-share --no-write --no-cache
```

The server binds to `127.0.0.1:3300`, rejects browser Origin headers and unexpected Host or bearer-token values, and exposes `/ws-stream`. The stream sends `delta`, final `message`, or `error` events; the configured transform returns the final message and a static error on failure. One successful uncached evaluation makes one OpenAI target request and no judge request. Package installation contacts the registry. The flags do not erase server-side or provider-side records. Stop the server with Ctrl+C.
