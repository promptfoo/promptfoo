# integration-opentelemetry/javascript (OpenTelemetry Tracing Example)

Run a [trace-based agent eval](https://www.promptfoo.dev/docs/guides/trace-based-agent-evals/) with a simulated provider. No API keys are needed. Start with port 4318 free and no external OTLP endpoints or headers configured.

## Quick Start

```bash
npx promptfoo@latest init --example integration-opentelemetry/javascript
cd integration-opentelemetry/javascript
npm install
npx promptfoo@latest eval -c promptfooconfig.trajectory.yaml --no-cache -o output.json
npx promptfoo@latest view
```

Expect one passing row. To see a failure, run `npx promptfoo@latest eval -c promptfooconfig.yaml --no-cache`. Both rows fail the one-second span limit because the simulated reasoning chain alone takes longer than a second.

## How It Works

1. **OTLP receiver starts automatically** - Promptfoo ensures the receiver is ready before evaluations begin
2. **Promptfoo generates a trace context** for each test case evaluation
3. **The trace context is passed to providers** via the `traceparent` field
4. **Providers create child spans** using standard OpenTelemetry SDKs
5. **Traces are sent to Promptfoo's OTLP endpoint** (port 4318 by default)
6. **Promptfoo correlates traces** with evaluations for analysis

## Files in This Example

| File                        | Description                                           |
| --------------------------- | ----------------------------------------------------- |
| `promptfooconfig.yaml`      | Evaluation config with tracing enabled and assertions |
| `provider-simple-traced.js` | Simulated RAG provider with comprehensive tracing     |
| `trace-assertions.js`       | Custom JavaScript assertion for trace validation      |
| `package.json`              | OpenTelemetry dependencies (v3.x API)                 |

## Instrumenting Your Provider

See [the provider](./provider-simple-traced.js) for W3C `traceparent` extraction and nested spans. It uses its own tracer to avoid replacing Promptfoo's global SDK. Each call ends its workflow span and awaits `forceFlush()` before returning or throwing.

## Trace-Based Assertions

This example demonstrates several trace assertion types:

```yaml
assert:
  # Count spans matching a pattern
  - type: trace-span-count
    value:
      pattern: 'retrieve_document_*'
      min: 3
      max: 3

  # Check span duration
  - type: trace-span-duration
    value:
      pattern: 'retrieve_document_*'
      max: 300 # milliseconds

  # Check for error spans
  - type: trace-error-spans
    value:
      max_count: 0
```

The trajectory-specific config at `promptfooconfig.trajectory.yaml` adds:

- `trajectory:tool-used`
- `not-trajectory:tool-used`
- `trajectory:tool-sequence`
- `trajectory:step-count`

Promptfoo accepts generic tool span attributes such as `tool.name` and `tool.arguments`, and it also recognizes Vercel AI SDK telemetry attributes such as `ai.toolCall.name`, `ai.toolCall.args`, `ai.toolCall.arguments`, and `ai.toolCall.input`.

## Viewing Traces

After running an evaluation, view traces in the web UI:

```bash
npx promptfoo@latest view
```

Open a result and select **Traces** to see:

- Hierarchical span visualization
- Duration bars showing relative timing
- Status indicators (OK/ERROR)
- Span attributes and events

## Environment Variables

The provider defaults to `http://127.0.0.1:4318/v1/traces`. `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` overrides the full URL. Otherwise the provider appends `/v1/traces` to `OTEL_EXPORTER_OTLP_ENDPOINT` unless the suffix is already present. To change ports, update both the exporter and `tracing.otlp.http.port`.

## Troubleshooting

### Traces Not Appearing

1. Verify `tracing.enabled: true` in config
2. Check OTLP receiver is running (look for port 4318 in logs)
3. Ensure trace context is properly parsed from `promptfooContext.traceparent`
4. If using an external collector, configure it to also send spans to Promptfoo
