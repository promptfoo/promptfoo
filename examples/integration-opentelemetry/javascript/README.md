# integration-opentelemetry/javascript (OpenTelemetry Tracing Example)

Check a simulated retrieval workflow with [trace and trajectory assertions](https://www.promptfoo.dev/docs/guides/trace-based-agent-evals/). The provider runs locally and needs no model credentials.

## Quick Start

Use a shell without external OTLP endpoints or authentication headers configured. Leave port 4318 free for Promptfoo's local receiver.

```bash
npx promptfoo@latest init --example integration-opentelemetry/javascript
cd integration-opentelemetry/javascript
npm install
npx promptfoo@latest eval -c promptfooconfig.trajectory.yaml --no-cache -o output.json
npx promptfoo@latest view
```

Expect one passing row. Open the result's **Traces** tab. Under `rag_agent_workflow`, three `retrieve_document_*` spans report the `search_corpus` tool. The final `response_generation` span reports `compose_answer`.

To see a failure, run the base config:

```bash
npx promptfoo@latest eval -c promptfooconfig.yaml --no-cache
```

Both rows intentionally fail the one-second limit on individual spans. The simulated reasoning steps together take longer than one second, so both `reasoning_chain` and its parent workflow exceed the limit. The separate p95 metric has zero weight.

## How It Works

- `provider-simple-traced.js` extracts the W3C `traceparent` that Promptfoo passes to each call and runs the workflow under that parent. Each provider instance has its own tracer and async context manager.
- The provider ends its workflow span and awaits `forceFlush()` before returning or throwing. This makes the spans available for assertions on the same row.
- `promptfooconfig.trajectory.yaml` checks the answer, retrieval count and latency, errors, tool order, forbidden tool use, and reasoning steps. The reported tool calls are simulated.
- `promptfooconfig.yaml` also runs `trace-assertions.js`, a custom check for the expected workflow stages.

## Environment Variables

The example defaults to `http://127.0.0.1:4318/v1/traces`. To change the receiver port, update `tracing.otlp.http.port` in the config and set [one of these exporter variables](https://opentelemetry.io/docs/specs/otel/protocol/exporter/#configuration-options):

- `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` sets the complete HTTP URL and takes precedence.
- `OTEL_EXPORTER_OTLP_ENDPOINT` sets a base URL. The example appends `/v1/traces` unless that suffix is already present.

Both configs disable sharing and bind the receiver to loopback. Avoid recording prompts, tool arguments, or secrets in span attributes. Check exported files before sharing them.

## Troubleshooting

If no spans arrive, check for an occupied port or a conflicting exporter URL. To also send spans to an external backend, configure a second exporter or an OpenTelemetry Collector that sends to both destinations. Sending only to an external collector leaves the local assertions without the workflow spans.
