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

[The simulated provider](./provider-simple-traced.js) extracts each row’s W3C `traceparent`, records child spans, and waits for the local receiver to accept the completed workflow before returning. An export failure rejects only the affected call. If the workflow also fails, the provider preserves the workflow error. In the **Traces** tab, look for three retrievals followed by response generation.

- [Trajectory checks](./promptfooconfig.trajectory.yaml) verify the answer, tool order, and span counts and durations.
- [The failure demo](./promptfooconfig.yaml) applies the same checks to both topics through `defaultTest`, including a [custom workflow check](./trace-assertions.js).

## Environment Variables

The provider defaults to `http://127.0.0.1:4318/v1/traces`. It sends HTTP spans directly to loopback addresses even when `HTTP_PROXY` is set. `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` overrides the full URL. Otherwise the provider appends `/v1/traces` to `OTEL_EXPORTER_OTLP_ENDPOINT` unless the suffix is already present. To change ports, update both the exporter and `tracing.otlp.http.port`.

## Troubleshooting

### Traces Not Appearing

1. Verify `tracing.enabled: true` in config
2. Check OTLP receiver is running (look for port 4318 in logs)
3. Ensure trace context is properly parsed from `promptfooContext.traceparent`
4. If using an external collector, configure it to also send spans to Promptfoo
