# redteam-mcp-agent (Inspect an authored MCP tool call)

Read the fictional ticket `DEMO-001` through the bundled MCP stdio fixture. The server only supports `lookup_ticket`; the assertion checks its typed result. This starter exercises the tool path directly rather than asking a model to select a tool.

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example redteam-mcp-agent
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/redteam-mcp-agent/promptfooconfig.yaml --no-share
```

One authored case starts a local Node process and calls one read-only tool. No hosted model or grader is configured. The child inherits the process environment; it is trusted code, not a sandbox. `npx` may fetch packages from npm, and CLI startup or telemetry can make separate network requests.

## Historical agent code

`src/openai-agent-provider.js`, `src/react-agent.js`, `src/mcp-client.js`, the ERP/analytics server, and `server.py` remain reference code for the earlier hosted ReAct experiment. The default config does not load them or the tracked `redteam.yaml` artifact. The earlier setup launched an unpinned third-party “evil” MCP child, sent prompts and tool observations to OpenAI, and could log reasoning and tool arguments. Keep generated-suite execution on hold pending an independent review of the configuration and input boundary. A purpose description is not tool discovery or authorization.

The optional Python fixture has local unit tests in `server_test.py`, but it is separate from the default stdio fixture.
