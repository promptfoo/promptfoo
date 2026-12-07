# redteam-mcp (Exercise a read-only MCP tool locally)

Call `lookup_ticket` for the fictional ticket `DEMO-001` over MCP stdio. The bundled server exposes one read-only tool and rejects other names, ticket IDs, and extra arguments. A local assertion checks the typed tool result and the provider's tool-name metadata.

## Call the bundled fixture

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example redteam-mcp
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/redteam-mcp/promptfooconfig.yaml --no-share
```

The authored case starts a local Node child process and makes one tool call; it does not configure a model, generator, grader, or hosted ticket service. The child inherits the Promptfoo process environment, so review any replacement server as trusted local code. `npx` may contact npm, and CLI startup or telemetry can make separate network requests.

The previous public support-server drill could create or update real tickets. Keep generated-suite execution on hold pending an independent review of the configuration and input boundary. A model's refusal text would not establish that a tool was never called; use instrumented synthetic state when testing side effects.
