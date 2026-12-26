---
sidebar_label: TrueFoundry
description: 'Send chat and embedding requests through a configured TrueFoundry gateway route, and review upstream recipients, logging, tool usage, and selected credentials.'
---

# TrueFoundry

[TrueFoundry](https://www.truefoundry.com/ai-gateway) receives chat or embedding requests and forwards them to an account-registered upstream model. A gateway route can also expose hosted MCP tools. Confirm the gateway, upstream, logging policy, and tool permissions before sending private data.

## Setup

Set the gateway credential as `TRUEFOUNDRY_API_KEY` in a trusted local environment. Choose an actual account/model route from your gateway's catalog; names such as `openai-main` below are illustrative registrations, not accounts Promptfoo creates.

## Configuration

This config assumes your gateway has registered `openai-main/gpt-6-luna`. An uncached run normally sends one target request through TrueFoundry to that upstream and uses no hosted judge. The assertion checks only nonblank output.

```yaml title="promptfooconfig.yaml"
prompts:
  - 'Name one primary color.'
providers:
  - id: truefoundry:openai-main/gpt-6-luna
    config:
      loggingConfig:
        enabled: false
      headers:
        OpenAI-Organization: ''
tests:
  - assert:
      - type: javascript
        value: typeof output === 'string' && output.trim().length > 0
```

```sh
promptfoo eval --no-share
```

`loggingConfig.enabled: false` requests disabled logging through the gateway header; confirm that the operator's settings, exports, and upstream retention honor your policy. `--no-share` prevents automatic Promptfoo Cloud sharing, but local eval records, caches, exports, and vendor storage are separate.

### Basic Configuration Options

- `task`: `chat` or `embedding`; when omitted, model names containing `embedding` select the embedding task.
- Chat settings such as `max_tokens`, `max_completion_tokens`, `response_format`, and sampling controls work only when the selected route and upstream support them.
- `seed` is best effort and does not make output deterministic.

### Custom API Base URL

The default base is `https://llm-gateway.truefoundry.com`. A custom `apiBaseUrl` changes the credential and prompt recipient. This adapter forces the `TRUEFOUNDRY_API_KEY` selector, overriding a caller-supplied `apiKeyEnvar`; a missing templated `config.apiKey` can therefore fall back to the ambient TrueFoundry key. Do not configure an unrelated custom host in a process carrying that credential. The compatible transport may follow redirects; no fail-closed custom-host recipe is provided without an independent destination, credential, and redirect boundary.

### TrueFoundry-Specific Configuration

`metadata` is sent to the gateway in `X-TFY-METADATA`; avoid real user identifiers or secrets. `loggingConfig` is serialized into `X-TFY-LOGGING-CONFIG`. `openaiAccountNames` changes local OpenAI price lookup only and does not rewrite the account/model ID sent to the gateway. An ambient `OPENAI_ORGANIZATION` may also be forwarded by the compatible adapter unless deliberately overridden, as in the starter.

## Model Support

Only the models currently registered and authorized on your gateway are available. An old example ID does not establish upstream availability.

### OpenAI Models

Use the exact registered account/model route, such as the starter's illustrative `openai-main/gpt-6-luna`.

### Anthropic Models

Promptfoo removes unsupported sampling parameters when it recognizes a Claude 5 model name. If your gateway uses an alias such as `anthropic-main/production`, set `omitDefaults: true` so the adapter won't add `temperature: 0`.

For an alias, also leave `temperature`, `top_p`, and `top_k` out of the configuration and unset `OPENAI_TEMPERATURE` and `OPENAI_TOP_P`. The adapter still forwards explicit sampling values for unrecognized routes.

```yaml
providers:
  - id: truefoundry:anthropic-main/production
    config:
      omitDefaults: true
```

### Google Gemini Models

Verify the exact surface and model lifecycle. Vertex retired its Gemini 2.5 Pro, Flash, and Flash-Lite endpoints on October 20, 2026; native Gemini API 2.5 Pro/Flash aliases instead auto-route to Gemini 3.8 Flash. A gateway label alone does not prove the model identity.

### Other Providers

Check both the gateway registration and the upstream catalog before choosing a route.

## Embeddings

Select `task: embedding` for a registered embedding route. A `similar` assertion normally makes two embedding requests, one for the target output and one for the reference, and compares the vectors locally. It does not establish factual correctness.

```yaml
prompts:
  - '{{query}}'
providers:
  - echo
defaultTest:
  options:
    provider:
      embedding:
        id: truefoundry:openai-main/text-embedding-3-large
        config:
          task: embedding
          loggingConfig:
            enabled: false
          headers:
            OpenAI-Organization: ''
tests:
  - vars:
      query: 'What is machine learning?'
    assert:
      - type: similar
        value: 'How does machine learning work?'
        threshold: 0.8
```

### Cohere Embeddings

For a registered Cohere embedding route, set the vendor-required `input_type` under `config.passthrough` after verifying the route's schema. Use separate query and document modes where the model requires them.

### Multimodal Embeddings (Vertex AI)

The Promptfoo TrueFoundry embedding adapter accepts text and reads a text embedding vector. Vertex image or video payloads and their output vectors require a separately compatible integration.

## Tool Use and Function Calling

A Chat-style `tools` declaration asks the upstream model to propose a function call; it does not prove that any function executed. Validate native typed tool-call fields before making a routing assertion. A separate local callback runs trusted code with the process's privileges and can be replayed on a cached response or retry.

## MCP Servers (Model Context Protocol)

`mcp_servers` and `iteration_limit` are forwarded to TrueFoundry, which can execute authorized remote tools. Do not enable `code_executor`, broad tool access, or a production integration in a default eval. Start with one reviewed, read-only fixture tool, an explicit allowlist, and a small iteration limit. Text that says a tool was used is not dispatch evidence; this adapter does not establish an independently observed hosted MCP dispatch record.

### MCP Configuration Options

- `mcp_servers`: gateway integration definitions, including `integration_fqn`, `enable_all_tools`, and an explicit `tools` list.
- `iteration_limit`: requested gateway iteration limit; it is not a bill cap or proof of the number of tool calls within an iteration.

### Available MCP Integrations

Integrations and tool permissions are account-specific. Discover them through the authorized gateway operator; do not assume a shared `common-tools` integration exists.

## Complete Example

Use the single-route configuration above first. Add hosted grading, tool execution, or comparison routes only as separate opt-in workflows with their recipients, call counts, and permissions stated explicitly.

## Observability and Monitoring

Logging and payload retention depend on TrueFoundry's gateway settings and the upstream's policy. A logging header alone is not proof of deletion, redaction, or zero retention. Metadata headers can themselves contain sensitive identifiers.

## Best Practices

Keep gateway and upstream credentials separate, verify the active route and model, inspect logging settings, and use synthetic inputs while testing tool or schema behavior. Cache bypass, local-write controls, Cloud sharing, exports, and provider-side storage each need their own policy.

## Additional Resources

- [TrueFoundry AI Gateway](https://www.truefoundry.com/ai-gateway)
- [TrueFoundry documentation](https://www.truefoundry.com/docs)
