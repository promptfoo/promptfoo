# integration-opentelemetry/python (Python OpenTelemetry Trace Example)

`provider.py` simulates a retrieval workflow and model call, then exports spans as OTLP protobuf over HTTP to `http://localhost:4318/v1/traces`. It does not call a real model or knowledge base. The two authored test rows use local trace assertions to check span counts, duration, and errors.

## Export the Python trace fixture

```bash
npx promptfoo@latest init --example integration-opentelemetry/python
cd integration-opentelemetry/python
```

The command above retrieves the installed CLI version's example (falling back to `main`), not this checkout. Inspect the downloaded files before evaluation. For the checkout, see [Run the checked-in version](../../README.md#run-the-checked-in-version).

Review `requirements.txt` and the Python provider before installing dependencies or running it; both are trusted local code. Keep the OTLP receiver bound to loopback and verify it is the intended receiver. Spans and evaluation outputs may be stored locally or shared separately; use `--no-share` for a reviewed evaluation if Cloud sharing is not intended. Do not put sensitive prompts, attributes, or exceptions in spans.

The included `parse_traceparent` is a narrow demo parser: it accepts decimal digits for the version and flags even though W3C trace context uses hexadecimal fields. An unsupported or malformed value can lose trace linkage. For a production integration, use the OpenTelemetry propagator and validate trace context rather than copying the regex. If switching to a batch processor, hold a reference to it and flush or shut it down before the provider exits; synchronous export and trace assertions do not measure end-to-end application performance.
