# integration-opentelemetry (OpenTelemetry Tracing)

Examples for using OpenTelemetry tracing with promptfoo.

Trace spans can retain prompts, tool arguments, responses, and other sensitive attributes. A configured external collector receives the exported spans; review each example's receiver binding, exporter endpoint, and retention before use.

## Examples

- [javascript](./javascript/) - Custom JS provider with OTEL tracing (JSON format)
- [python](./python/) - Custom Python provider with OTEL tracing (protobuf format)
- [built-in](./built-in/) - Built-in OTEL tracing with standard providers (OpenAI, Anthropic, Azure)
