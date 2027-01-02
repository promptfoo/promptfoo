---
sidebar_label: LiteLLM
title: LiteLLM Provider - Access 400+ LLMs with Unified API
description: Use LiteLLM with promptfoo to evaluate 400+ language models through a unified OpenAI-compatible interface. Supports chat, completion, and embedding models.
keywords:
  [
    litellm,
    llm provider,
    openai compatible,
    language models,
    ai evaluation,
    gpt-6,
    claude,
    gemini,
    llama,
    mistral,
    embeddings,
    promptfoo,
  ]
---

# LiteLLM

[LiteLLM](https://docs.litellm.ai/docs/) is an OpenAI-compatible proxy for models from multiple providers.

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

Use the model name exposed by your proxy, such as `litellm:gpt-6.3-astra`. If the model requires Responses for function tools, configure the proxy to forward those Chat Completions requests to the Responses API.

For a Claude route such as `litellm:anthropic/claude-sonnet-5-6`, Promptfoo omits unsupported sampling settings and forced tool choices. If your proxy exposes a custom alias, use it exactly and configure the restrictions on the proxy. Promptfoo cannot identify the upstream model from an opaque alias.

#### Completion models

```yaml
providers:
  - id: litellm:completion:<model name>
```

By default, `litellm:completion` lets the proxy choose generation settings. Explicit settings and OpenAI environment variables such as `OPENAI_MAX_TOKENS` and `OPENAI_STOP` still apply. To keep Promptfoo's previous defaults, including the 1,024-token limit and stop sequences, set `omitDefaults: false` under `config`.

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
      apiBaseUrl: http://localhost:4000
      # apiKey: "{{ env.LITELLM_API_KEY }}"  # optional, overrides LITELLM_API_KEY
```

### 3. Using OpenAI provider with LiteLLM

Since LiteLLM uses the OpenAI format, you can use the OpenAI provider:

```yaml
providers:
  - id: openai:chat:gpt-6-luna
    config:
      apiBaseUrl: http://localhost:4000
      apiKeyEnvar: LITELLM_API_KEY # the OpenAI provider reads OPENAI_API_KEY unless you redirect it
```

## Configuration

### Basic configuration

```yaml
providers:
  - id: litellm:gpt-6-luna # Sends LITELLM_API_KEY as the bearer token
    config:
      reasoning_effort: none
      # apiKey: "{{ env.LITELLM_API_KEY }}"  # optional, overrides LITELLM_API_KEY
      temperature: 0.7
      max_completion_tokens: 1000
```

### Advanced configuration

Set standard OpenAI options directly under `config`. Put proxy-specific request fields under `passthrough`:

```yaml
providers:
  - id: litellm:claude-sonnet-5 # Sends LITELLM_API_KEY; the proxy holds ANTHROPIC_API_KEY
    config:
      # apiKey: "{{ env.LITELLM_API_KEY }}"  # optional, overrides LITELLM_API_KEY
      max_tokens: 4096
      passthrough:
        metadata:
          tags: [evals]
```

## Environment Variables

The LiteLLM-specific environment variables are:

- `LITELLM_API_KEY` - API key sent to the LiteLLM proxy server as a bearer token
- `LITELLM_API_BASE` - Base URL for the LiteLLM proxy server (default: `http://0.0.0.0:4000`)

Set upstream credentials such as `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `AZURE_API_KEY` on the proxy. Promptfoo does not use them to authenticate with the proxy by default. For bearer authentication, set `LITELLM_API_KEY`, `config.apiKey`, or `config.apiKeyEnvar`. If your gateway uses a custom credential header, set it under `config.headers`. When a request without credentials is rejected for authentication, Promptfoo includes the bearer-key guidance in the error.

For a gateway that expects `x-api-key`:

```yaml
providers:
  - id: litellm:chat:my-model
    config:
      headers:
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
          # apiKey: "{{ env.LITELLM_API_KEY }}"  # optional, overrides LITELLM_API_KEY
```

## Complete Example

Here's a complete example using multiple LiteLLM models:

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
description: LiteLLM evaluation example

providers:
  # Chat models
  - id: litellm:gpt-6-luna
  - id: litellm:claude-sonnet-5 # Sends LITELLM_API_KEY; the proxy holds ANTHROPIC_API_KEY
    # config:
    # apiKey: "{{ env.LITELLM_API_KEY }}"  # optional, overrides LITELLM_API_KEY

  # Embedding model for similarity checks
  - id: litellm:embedding:text-embedding-3-large

prompts:
  - 'Translate this to {{language}}: {{text}}'

tests:
  - vars:
      language: French
      text: 'Hello, world!'
    assert:
      - type: contains
        value: 'Bonjour'
      - type: similar
        value: 'Bonjour, le monde!'
        threshold: 0.8
        provider: litellm:embedding:text-embedding-3-large
```

## Supported Models

LiteLLM supports models from all major providers:

- **OpenAI**: GPT-6 Luna, GPT-6.1 Terra and embeddings
- **Anthropic**: Claude 5, Claude 4.x, and earlier models
- **Google**: Gemini and PaLM models
- **Meta**: Llama models
- **Mistral**: All Mistral models
- **And 400+ more models**

For a complete list of supported models, see the [LiteLLM model documentation](https://docs.litellm.ai/docs/providers).

## Supported Parameters

All standard LiteLLM parameters are passed through:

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
