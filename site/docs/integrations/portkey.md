---
sidebar_label: Portkey AI
description: Use Portkey managed prompts, gateway targets, or MCP servers with Promptfoo. Review which variables, provider keys, tool calls, and outputs reach each service.
---

# Portkey AI integration

Promptfoo can render a managed prompt through Portkey, send model requests through its gateway, or connect to a Portkey MCP server. These paths have different recipients and credentials. The `portkey://` path sends **all test variables** to Portkey's `/v1/prompts/<id>/render` endpoint; the rendered messages then go to the configured target.

To reference prompts in Portkey:

1. Set the `PORTKEY_API_KEY` environment variable.

2. Use the `portkey://` prefix for your prompts, followed by the Portkey prompt ID. For example:

   ```yaml
   sharing: false
   prompts:
     - 'portkey://REVIEWED_PROMPT_ID'

   providers:
     - echo

   tests:
     - vars:
         topic: SYNTHETIC_TOPIC
       assert:
         - type: contains
           value: SYNTHETIC_TOPIC
   ```

Replace the prompt ID with an approved prompt in your account that renders the `topic` variable. The example contacts Portkey even though Echo is the target; do not include private or unrelated variables. Use `eval --no-share` to disable automatic result sharing and manage local storage separately.

Note that promptfoo does not follow the temperature, model, and other parameters set in Portkey. You must set them in the `providers` configuration yourself.

## Using Portkey gateway

The Portkey AI gateway is directly supported by promptfoo. See also:

- [Portkey's documentation on integrating promptfoo](https://portkey.ai/docs/integrations/libraries/promptfoo)

Example:

```yaml
providers:
  - id: portkey:gpt-6-luna
    config:
      portkeyProvider: openai
```

### Credentials

A Portkey request can carry two credentials, and they are sent in different places:

| Credential                  | Sent as                 | Set with                                        |
| --------------------------- | ----------------------- | ----------------------------------------------- |
| Your Portkey key            | `x-portkey-api-key`     | `PORTKEY_API_KEY`, or `portkeyApiKey` in config |
| The upstream provider's key | `Authorization: Bearer` | `OPENAI_API_KEY`, or `apiKey` in config         |

When Portkey holds the provider credential — a model catalog provider slug or a virtual key — the Portkey key is all you need, and promptfoo does not forward a provider key. A provider key is only sent for direct passthrough, such as `portkeyProvider: openai` with no slug.

To send additional headers, use `config.headers`:

```yaml
providers:
  - id: portkey:gpt-6-luna
    config:
      portkeyProvider: openai
      headers:
        x-my-header: my-value
```

### Model catalog

Copy the AI provider slug and model name from Portkey's [model catalog](https://portkey.ai/docs/product/model-catalog). Use `@<ai-provider-slug>/<model-name>` after the `portkey:` prefix:

```yaml
providers:
  - id: 'portkey:@bedrock-eu/eu.anthropic.claude-sonnet-4-5-20250929-v1:0'
```

Colons in the model name are preserved.

Alternatively, set the provider slug in `config.portkeyProvider`:

```yaml
providers:
  - id: 'portkey:eu.anthropic.claude-sonnet-4-5-20250929-v1:0'
    config:
      portkeyProvider: '@bedrock-eu'
```

Use a `PORTKEY_API_KEY` from a workspace with access to the AI provider. You don't need `OPENAI_API_KEY` for either catalog form.

### Other options

Promptfoo uses `config.portkeyApiBaseUrl` first, then `PORTKEY_API_BASE_URL`, and defaults to `https://api.portkey.ai/v1`.

Set optional gateway metadata and routing only after reviewing the selected destination. A custom `portkeyApiBaseUrl` can receive the Portkey key, upstream provider key, and request content. Verify its exact HTTPS origin before supplying either credential; do not place keys directly in the config.

`portkey`-prefixed config keys, except `portkeyApiBaseUrl`, are sent as the matching [Portkey header](https://portkey.ai/docs/api-reference/inference-api/headers), so `portkeyCacheNamespace` becomes `x-portkey-cache-namespace`. Common options:

| Parameter                  | Description                                                    |
| -------------------------- | -------------------------------------------------------------- |
| `portkeyApiKey`            | Portkey credential.                                            |
| `portkeyProvider`          | AI provider slug (`@my-provider`) or provider name.            |
| `portkeyVirtualKey`        | Legacy credential reference. Use a model catalog slug instead. |
| `portkeyConfig`            | Config ID or JSON object for routing, caching, and fallbacks.  |
| `portkeyCustomHost`        | Base URL for privately hosted models.                          |
| `portkeyMetadata`          | Metadata for filtering in Portkey analytics.                   |
| `portkeyTraceId`           | Correlates related requests.                                   |
| `portkeyCacheForceRefresh` | Fetches a new response and updates the Portkey cache.          |
| `portkeyCacheNamespace`    | Partitions the cache store.                                    |
| `portkeyRequestTimeout`    | Timeout in milliseconds.                                       |

```yaml
providers:
  - id: portkey:gpt-6-luna
    config:
      portkeyProvider: openai
      portkeyMetadata:
        team: platform
      portkeyTraceId: nightly-eval
```

## Portkey MCP Gateway

Promptfoo can connect to [Portkey's MCP Gateway](https://portkey.ai/docs/product/mcp-gateway/) in two ways. Use the [`mcp` provider](/docs/providers/mcp/) to test or red team the MCP server directly. To test an LLM application that uses the server, add the same server block to the model provider's [`mcp` config](/docs/integrations/mcp/).

`PORTKEY_API_BASE_URL` does not configure the MCP connection. Put the MCP Gateway URL in `server.url` instead.

Set `PORTKEY_MCP_URL` only after verifying the registered server slug and approved tool set. The gateway exposes each registered server at `https://mcp.portkey.ai/<server-slug>/mcp`, where `<server-slug>` is the slug from Portkey's MCP Registry. For non-interactive CLI and CI runs, send a workspace user API key with `mcp invoke` permission in the `x-portkey-api-key` header. Without an API key, Portkey starts an interactive OAuth flow intended for browser-based clients. See [Portkey's authentication guide](https://portkey.ai/docs/product/mcp-gateway/authentication).

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - '{{prompt}}'

providers:
  - id: mcp
    config:
      enabled: true
      server:
        name: portkey-gateway
        url: '{{ env.PORTKEY_MCP_URL }}'
        headers:
          x-portkey-api-key: '{{env.PORTKEY_API_KEY}}'

tests:
  # Each test calls one tool. The prompt is a JSON tool-call payload.
  - vars:
      prompt: '{"tool": "your_tool_name", "args": {"param1": "value1"}}'
    assert:
      - type: javascript
        value: >-
          (() => {
            const result = context.providerResponse?.raw;
            return result?.isError !== true && Array.isArray(result?.content) &&
              result.content.length === 1 && result.content[0]?.type === 'text' &&
              result.content[0]?.text === 'FIXTURE_OK';
          })()
```

Replace the placeholder with an approved, side-effect-free fixture tool that returns exactly one MCP text content item `FIXTURE_OK`. The assertion rejects protocol-level `isError` results even if their text contains the marker. Each functional test sends one JSON tool call in the form `{"tool": "tool_name", "args": {...}}`. For separately authorized red team planning, review the same `id: mcp` target and the [`mcp` plugin](/docs/red-team/plugins/mcp/); Promptfoo converts generated attacks into valid calls to the server's tools.
