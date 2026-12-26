# provider-model-armor (Google Cloud Model Armor)

Pass two synthetic Model Armor responses through the bundled transform and check the resulting guardrail flags. One fixture reports no match; the other reports a prompt-injection match. This tests the local mapping, not Google's detection or blocking behavior.

To retrieve the published example, run

```bash
npx promptfoo@latest init --example provider-model-armor
```

In a source checkout, install dependencies with `npm ci`, then run from the repository root.

```bash
npm run local -- eval -c examples/provider-model-armor/promptfooconfig.yaml --no-share --no-write
```

The default invokes a local fixture provider twice, with no Google key, hosted scan, or model grader. The transform rejects incomplete or inconsistent filter results and projects only the aggregate state into metadata. Initialization and CLI startup may still contact package or telemetry services.

## Live integrations require separate setup

`promptfooconfig.direct.yaml` is a deliberately non-runnable template with a reserved `.invalid` host and no bearer credential. Google's direct API receives the submitted text and access token when a real authenticated request is made. Do not replace the placeholder or add the token until the HTTP provider's credential-bearing redirect behavior has been verified for your route. Review [Google's Model Armor documentation](https://cloud.google.com/security-command-center/docs/model-armor-overview), project, region, template permissions, TLS validation, retention, and billing. A filter match is not evidence that an inspect-only deployment blocked a request. The transform's response-side export is `transformModelArmorModelResponse`; use it only with `sanitizeModelResponse`.

For a paid Vertex request, replace PROJECT and TEMPLATE in `promptfooconfig.vertex.yaml`. Use Application Default Credentials and confirm that the chosen model and region support Model Armor. A response-template block can surface as a provider error. Verify enforcement separately.
