---
sidebar_label: LiteLLM
title: LiteLLM Provider
description: Configure a trusted LiteLLM proxy for chat, completion, and embedding requests, with separate proxy and upstream credentials and explicit cache limits.
keywords:
  [
    litellm,
    llm provider,
    openai compatible,
    language models,
    ai evaluation,
    gpt-4,
    claude,
    gemini,
    llama,
    mistral,
    embeddings,
    promptfoo,
  ]
---

# LiteLLM

[LiteLLM](https://docs.litellm.ai/docs/) is an OpenAI-compatible proxy. It receives the submitted prompt or embedding text and routes it to a configured upstream provider. Run the proxy separately with its upstream credentials and verify the actual model route.

The adapter's current default client destination is `http://0.0.0.0:4000`, which is a wildcard bind address rather than a suitable pinned client address. For a loopback demo, bind the proxy to `127.0.0.1` and set:

```sh
export LITELLM_API_BASE=http://127.0.0.1:4000
```

Use a dedicated proxy credential if the proxy requires authentication; do not reuse an upstream OpenAI or Anthropic key as the proxy bearer.

## Usage

You can use LiteLLM with promptfoo in three ways:

### 1. Dedicated LiteLLM provider

The LiteLLM provider supports chat, completion, and embedding models.

#### Chat models (default)

```yaml
providers:
  - id: litellm:<model name>
  # or explicitly:
  - id: litellm:chat:<model name>
```

Example:

```yaml
providers:
  - id: litellm:gpt-6-luna
  # or
  - id: litellm:chat:gpt-6-luna
```

Use `litellm:gpt-6.2-astra` or `litellm:gpt-6.2-sol` when your proxy exposes those model names. You can use Chat Completions function tools with either model. [LiteLLM routes these requests to OpenAI's Responses API](https://docs.litellm.ai/blog/gpt-6-2-astra-sol).

#### Completion models

```yaml
providers:
  - id: litellm:completion:<model name>
```

#### Embedding models

```yaml
providers:
  - id: litellm:embedding:<model name>
```

Example:

```yaml
providers:
  - id: litellm:embedding:text-embedding-3-large
```

### 2. Using with LiteLLM proxy server

If you're running a LiteLLM proxy server:

```yaml
providers:
  - id: litellm:gpt-6-luna # Sends LITELLM_API_KEY as the bearer token
    config:
      apiBaseUrl: http://127.0.0.1:4000
```

### 3. Using OpenAI provider with LiteLLM

Since LiteLLM uses the OpenAI format, you can use the OpenAI provider:

```yaml
providers:
  - id: openai:chat:gpt-6-luna
    config:
      apiBaseUrl: http://127.0.0.1:4000
      apiKeyEnvar: LITELLM_API_KEY # exclusive selector for the compatible adapter
      headers:
        OpenAI-Organization: ''
```

## Configuration

### Basic configuration

```yaml
providers:
  - id: litellm:gpt-6-luna # Sends LITELLM_API_KEY as the bearer token
    config:
      temperature: 0.7
      max_tokens: 1000
```

### Advanced configuration

Set standard OpenAI options directly under `config`. Put proxy-specific request fields under `passthrough`:

```yaml
providers:
  - id: litellm:claude-sonnet-5 # Sends LITELLM_API_KEY; the proxy holds ANTHROPIC_API_KEY
    config:
      max_tokens: 4096
      passthrough:
        metadata:
          tags: [evals]
```

## Environment Variables

The LiteLLM-specific environment variables are:

- `LITELLM_API_KEY` - API key sent to the LiteLLM proxy server as a bearer token
- `LITELLM_API_BASE` - Proxy base. Explicitly set a trusted destination; the current default is the wildcard client address `http://0.0.0.0:4000`.

A custom `LITELLM_API_BASE` receives the proxy bearer key, and the compatible transport may follow redirects. Verify the final destination and enforce egress separately. Set upstream credentials such as `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `AZURE_API_KEY` on the proxy. Promptfoo does not use them to authenticate with the proxy by default. For bearer authentication, set `LITELLM_API_KEY`, `config.apiKey`, or `config.apiKeyEnvar`. If your gateway uses a custom credential header, set it under `config.headers`. When a request without credentials is rejected for authentication, Promptfoo includes the bearer-key guidance in the error.

The wrapper's direct `toJSON()` can include configured credential headers. A header-only gateway configuration can therefore expose a resolved key in serialized config, eval records, exports, or Cloud shares. The fragment below is illustrative only; verify the destination and key before loading it, suppress any bearer credential with a deliberately unused selector, and use `--no-write --no-share --no-cache` without exporting when handling secrets:

```yaml
providers:
  - id: litellm:chat:my-model
    config:
      apiBaseUrl: https://gateway.example.invalid/v1
      apiKeyEnvar: UNUSED_GATEWAY_BEARER_SELECTOR
      apiKeyRequired: false
      headers:
        OpenAI-Organization: ''
        x-api-key: '{{ env.GATEWAY_API_KEY }}'
```

## Embedding Configuration

LiteLLM supports embedding models that can be used for similarity metrics and other tasks. You can specify an embedding provider globally or for individual assertions.

### 1. Set a default embedding provider for all tests

```yaml
defaultTest:
  options:
    provider:
      embedding:
        id: litellm:embedding:text-embedding-3-large
```

### 2. Override the embedding provider for a specific assertion

```yaml
assert:
  - type: similar
    value: Reference text
    provider:
      id: litellm:embedding:text-embedding-3-large
```

Additional configuration options can be passed through the `config` block if needed:

```yaml
defaultTest:
  options:
    provider:
      embedding:
        id: litellm:embedding:text-embedding-3-large # Sends LITELLM_API_KEY as the bearer token
        config:
          apiBaseUrl: http://127.0.0.1:4000
          headers:
            OpenAI-Organization: ''
```

## Complete Example

Assuming the local proxy has a `gpt-6-luna` route, this makes one normal target request and no hosted grading request:

```yaml title="promptfooconfig.yaml"
prompts:
  - 'Name one primary color.'
providers:
  - id: litellm:gpt-6-luna
    config:
      apiBaseUrl: http://127.0.0.1:4000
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

A `similar` assertion using an embedding provider would additionally send the output and reference to that route, normally two embedding requests. Do not put an embedding provider in the top-level text-target list. Local result storage, response caches, exports, proxy logging, and upstream retention are separate from `--no-share`.

## Supported Models

The proxy's configured routes and the upstream catalog determine availability. Check the [LiteLLM provider documentation](https://docs.litellm.ai/docs/providers) and your proxy's own model list; a historical ID or a claimed model count is not a deployment guarantee.

## Supported Parameters

Only parameters emitted by the compatible adapter and accepted by the selected proxy route are effective. Common chat fields include:

- `temperature`
- `max_tokens`
- `top_p`
- `frequency_penalty`
- `presence_penalty`
- `stop`
- `response_format`
- `tools` / `functions`
- `seed`
- Provider-specific parameters

## Tips

1. **Model naming**: Use exact model names as specified in LiteLLM's documentation
2. **API keys**: Set appropriate API keys for each provider
3. **Proxy server**: Consider running a LiteLLM proxy server for better control
4. **Rate limiting**: LiteLLM handles rate limiting automatically
5. **Cost tracking**: LiteLLM provides built-in cost tracking

## Troubleshooting

If you encounter issues:

1. Verify API keys are correctly set
2. Check model name matches LiteLLM's documentation
3. Ensure LiteLLM proxy server (if using) is accessible
4. Review provider-specific requirements in LiteLLM docs

## See Also

- [LiteLLM Documentation](https://docs.litellm.ai/docs/)
- [Provider Configuration](./index.md)
- [OpenAI Provider](./openai.md)
