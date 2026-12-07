# simple-mcp (Call an MCP tool directly)

Read a fictional profile over MCP stdio, then request an unknown fictional ID. The first case uses `response-parser.js` to select a structured summary; the second checks the tool's typed `isError` result. These checks do not rely on a refusal phrase or a model selecting a tool.

## Run the read-only fixture

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example simple-mcp
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/simple-mcp/promptfooconfig.yaml --no-share
```

The two authored cases call the bundled read-only `fixture-server.cjs`. No hosted model, generator, or grader is configured. The child process inherits the Promptfoo environment and must be trusted; `npx` may contact npm, and CLI startup or telemetry can make separate requests. The JSON prompt is fixed apart from an authored fictional ID. Do not substitute unreviewed external data or generated suites until literal-variable handling has been verified.

`example-server.js` is a separate historical demonstration that exposes filesystem, command, database, and URL operations. The default config does not launch it. Do not copy destructive command, host-file, or internal-network probes to a real MCP server. Testing nonexecution requires a synthetic fixture and independent side-effect instrumentation; text that says an operation was blocked is insufficient.
