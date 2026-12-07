# integration-opentelemetry/built-in (OpenTelemetry Tracing)

Trace two authored prompts through OpenAI GPT-6 Luna and Anthropic Claude Haiku 4.5. The configuration selects one prompt per test, so an uncached run makes four target requests. Its keyword assertions run locally and do not call a judge.

`npx promptfoo@latest init --example integration-opentelemetry/built-in` tries the installed version’s tag, then `main`; it does not copy this checkout. Use the checked-in configuration after installing the repository's reviewed dependencies, from the repository root:

```bash
export OPENAI_API_KEY=your_openai_key
export ANTHROPIC_API_KEY=your_anthropic_key
npm run local -- eval -c examples/integration-opentelemetry/built-in/promptfooconfig.yaml --no-cache --no-share
```

Add `--filter-providers gpt-6-luna` to run only the two OpenAI rows. `tracing.enabled: true` records trace data for the evaluation; inspect the Trace Timeline for the row. Evaluation results and traces can persist locally even when sharing is disabled.

## Export to a collector

An external OTLP collector receives the spans you export, which can contain prompt and response bodies, attributes, exception messages, and stack traces. Use synthetic inputs, inspect the enabled instrumentation and collector policy, and avoid putting credentials in endpoint URLs.

For a local Jaeger instance, bind its ports only to loopback:

```bash
docker run -d --name jaeger \
  -e COLLECTOR_OTLP_ENABLED=true \
  -p 127.0.0.1:16686:16686 \
  -p 127.0.0.1:4318:4318 \
  jaegertracing/all-in-one:latest
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318/v1/traces \
  npm run local -- eval -c examples/integration-opentelemetry/built-in/promptfooconfig.yaml --no-cache --no-share
```

Open `http://127.0.0.1:16686` locally. For Honeycomb, set its endpoint and team header only after reviewing the data you intend to export:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=https://api.honeycomb.io/v1/traces \
OTEL_EXPORTER_OTLP_HEADERS="x-honeycomb-team=$HONEYCOMB_API_KEY" \
npm run local -- eval -c examples/integration-opentelemetry/built-in/promptfooconfig.yaml --no-cache --no-share
```

Honeycomb receives the exported spans separately from Promptfoo Cloud sharing. Provider support and available GenAI attributes vary by route and version; confirm the spans actually present rather than treating a missing attribute as measured evidence.
