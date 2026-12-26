---
sidebar_label: Generic Webhook
description: 'Send a rendered Promptfoo prompt and optional configuration to a trusted webhook over HTTP POST, then use its JSON output field as the target response.'
---

# Generic Webhook

The webhook provider sends the rendered prompt to the configured URL. If you include provider `config`, the entire object is sent in the JSON body; it is not local-only configuration. Use a trusted endpoint and synthetic inputs when testing. The provider does not add authentication headers, reject redirects, or validate an HTTP success status before accepting a string `output`. Its error diagnostics can include the response body or raw transport error.

For a local fixture listening on loopback:

```yaml title="promptfooconfig.yaml"
prompts:
  - hello
providers:
  - webhook:http://127.0.0.1:8080/webhook
tests:
  - assert:
      - type: equals
        value: hello
```

The fixture receives:

```json
{ "prompt": "hello" }
```

It expects a successful (2xx) HTTP response with JSON in this format. Non-2xx
responses are provider errors, even if their body contains an `output` field:

```json
{ "output": "hello" }
```

Run `npx promptfoo@latest eval --no-share` after starting the fixture. Cache hits may suppress another webhook invocation; use `--no-cache` if you need a fresh request. Eval results may still be stored locally.

## Passing custom properties

```yaml
providers:
  - id: webhook:http://127.0.0.1:8080/webhook
    config:
      mode: synthetic
```

The webhook receives both fields:

```json
{ "prompt": "hello", "config": { "mode": "synthetic" } }
```

Do not put credentials or private local settings in this object unless the webhook is explicitly authorized to receive them. For authenticated requests and explicit status validation, use the [HTTP provider](/docs/providers/http) and verify its transport settings.
