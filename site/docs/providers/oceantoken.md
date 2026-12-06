---
title: OceanToken
sidebar_label: OceanToken
description: 'Use OceanToken with promptfoo to evaluate language models from every leading lab through one OpenAI-compatible endpoint and one API key.'
---

# OceanToken

[OceanToken](https://oceantoken.ai) is an OpenAI-compatible API for language, image, video, speech and embedding models from the leading labs (OpenAI, Anthropic, Google, DeepSeek, Qwen, Moonshot, Z.ai, MiniMax and others), billed from one prepaid balance.

OceanToken follows the OpenAI API format, so it works with promptfoo's [OpenAI provider](/docs/providers/openai/) by setting `apiBaseUrl`.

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
      temperature: 0.2

  - id: openai:chat:anthropic/claude-sonnet-5.5
    label: Claude Sonnet 5.5 (OceanToken)
    config:
      apiBaseUrl: https://api.oceantoken.ai/v1
      apiKeyEnvar: OCEANTOKEN_API_KEY

  - id: openai:chat:google/gemini-3.5-flash
    label: Gemini 3.5 Flash (OceanToken)
    config:
      apiBaseUrl: https://api.oceantoken.ai/v1
      apiKeyEnvar: OCEANTOKEN_API_KEY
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
```

## Notes

- Reasoning models accept `reasoning_effort` where the underlying model supports it.
- Prices per model are listed at [oceantoken.ai/models](https://oceantoken.ai/models); promptfoo's cost column uses its own price table, so it may show no cost for models it does not know.
