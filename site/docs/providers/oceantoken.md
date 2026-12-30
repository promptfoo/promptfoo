---
title: OceanToken
sidebar_label: OceanToken
sidebar_position: 60
description: Configure OceanToken chat and embedding models in promptfoo using the OpenAI-compatible API, a dedicated key variable, and model-specific reasoning settings.
---

# OceanToken

[OceanToken](https://oceantoken.ai) provides an OpenAI-compatible API for chat and embedding models.

Use the [OpenAI provider](/docs/providers/openai/) with OceanToken's `apiBaseUrl` and `apiKeyEnvar`. The empty `OpenAI-Organization` header prevents forwarding an organization ID set in `OPENAI_ORGANIZATION`.

## Setup

1. Create an API key at [oceantoken.ai](https://oceantoken.ai).
2. Set it as an environment variable:

```sh
export OCEANTOKEN_API_KEY=your_key
```

## Configuration

Model IDs use the `publisher/model` form listed at [oceantoken.ai/models](https://oceantoken.ai/models).

```yaml
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
providers:
  - id: openai:chat:deepseek/deepseek-v4-pro
    label: DeepSeek V4 Pro (OceanToken)
    config:
      apiBaseUrl: https://api.oceantoken.ai/v1
      apiKeyEnvar: OCEANTOKEN_API_KEY
      headers:
        OpenAI-Organization: ''
      temperature: 0.2

  - id: openai:chat:anthropic/claude-sonnet-5.5
    label: Claude Sonnet 5.5 (OceanToken)
    config:
      apiBaseUrl: https://api.oceantoken.ai/v1
      apiKeyEnvar: OCEANTOKEN_API_KEY
      headers:
        OpenAI-Organization: ''

  - id: openai:chat:google/gemini-3.5-flash
    label: Gemini 3.5 Flash (OceanToken)
    config:
      apiBaseUrl: https://api.oceantoken.ai/v1
      apiKeyEnvar: OCEANTOKEN_API_KEY
      headers:
        OpenAI-Organization: ''
```

## Embeddings

```yaml
defaultTest:
  options:
    provider:
      embedding:
        id: openai:embedding:qwen/qwen3-embedding-8b
        config:
          apiBaseUrl: https://api.oceantoken.ai/v1
          apiKeyEnvar: OCEANTOKEN_API_KEY
          headers:
            OpenAI-Organization: ''
```

## Notes

- For a chat model that supports reasoning effort, set `passthrough: { reasoning_effort: low }` under `config`. This sends the option even when promptfoo does not recognize the model name.
- Prices per model are listed at [oceantoken.ai/models](https://oceantoken.ai/models); promptfoo's cost column uses its own price table, so it may show no cost for models it does not know.
