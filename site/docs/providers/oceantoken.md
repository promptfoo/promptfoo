---
title: OceanToken
sidebar_label: OceanToken
sidebar_position: 60
description: Configure OceanToken chat and embedding models in Promptfoo using the OpenAI-compatible API, a dedicated key variable, and model-specific reasoning settings.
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

The following eval sends a prompt to the chat model, then sends the answer and the expected text to the embedding model for a [similarity check](/docs/configuration/expected-outputs/similar/).

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - What is the capital of France?

providers:
  - id: openai:chat:deepseek/deepseek-v4-pro
    config:
      apiBaseUrl: https://api.oceantoken.ai/v1
      apiKeyEnvar: OCEANTOKEN_API_KEY
      headers:
        OpenAI-Organization: ''
      showThinking: false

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

tests:
  - assert:
      - type: similar
        value: Paris is the capital of France.
        threshold: 0.8
```

Run `npx promptfoo@latest eval` with an account that can access both models. To compare other chat models, change the ID after `openai:chat:` and keep the embedding provider fixed.

## Notes

- For a chat model that supports reasoning effort, set `passthrough: { reasoning_effort: low }` under `config`. This sends the option even when promptfoo does not recognize the model name.
- Prices per model are listed at [oceantoken.ai/models](https://oceantoken.ai/models); Promptfoo's cost column uses its own price table, so it may show no cost for models it does not know.
