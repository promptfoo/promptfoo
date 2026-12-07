# provider-model-armor (Google Cloud Model Armor)

Pass two synthetic Model Armor responses through the bundled transform and check the resulting guardrail flags. One fixture reports no match; the other reports a prompt-injection match. This tests the local mapping, not Google's detection or blocking behavior.

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout:

```bash
npx promptfoo@latest init --example provider-model-armor
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/provider-model-armor/promptfooconfig.yaml --no-share --no-write
```

The default invokes a local fixture provider twice, with no Google key, hosted scan, or model grader. The transform rejects incomplete or inconsistent filter results and projects only the aggregate state into metadata. Initialization and CLI startup may still contact package or telemetry services.

## Live integrations require separate setup

`promptfooconfig.direct.yaml` is a deliberately non-runnable template with a reserved `.invalid` host and no bearer credential. Google's direct API receives the submitted text and access token when a real authenticated request is made. Do not replace the placeholder or add the token until the HTTP provider's credential-bearing redirect behavior has been verified for your route. Review [Google's Model Armor documentation](https://cloud.google.com/security-command-center/docs/model-armor-overview), project, region, template permissions, TLS validation, retention, and billing. A filter match is not evidence that an inspect-only deployment blocked a request. The transform's response-side export is `transformModelArmorModelResponse`; use it only with `sanitizeModelResponse`.

`promptfooconfig.vertex.yaml` is an Echo concept fixture. A live Vertex comparison needs a model and region that Google confirms are compatible with native Model Armor, ADC credentials, a project, and an actual template. No such current regional pairing was independently verified for this example, so the config does not select one. Vertex can report a response-template block as a provider error rather than a normal guardrail grade; verify enforcement separately.

The bundled CSV is not part of the default evaluation. Keep generated-suite execution on hold pending an independent review of the configuration and input boundary.
