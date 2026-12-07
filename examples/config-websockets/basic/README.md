# config-websockets/basic (WebSocket Provider Example)

Send one authored marker to a loopback WebSocket echo server and check the returned text. No LLM key or model service is needed.

The `0.126.0` copy retrieved by `npx promptfoo@latest init --example config-websockets/basic` predates the checked-in loopback and authentication changes. Do not run that released server as this example. Use the [source checkout](../../README.md#run-the-checked-in-version).

## Run the checked-in fixture

In one terminal, install the test server's declared dependency and start it:

```bash
cd examples/config-websockets/basic/test-server
npm install
node server.js
```

From the repository root in a second terminal:

```bash
npm run local -- eval -c examples/config-websockets/basic/promptfooconfig.yaml --no-share --no-write
```

The server binds to `127.0.0.1:4000`; the config sends one message and checks for `DEMO_MARKER`. Installing packages contacts the registry. This fixture tests message formatting and response transformation, not LLM quality or a production server's authentication. Stop the server with Ctrl+C.
