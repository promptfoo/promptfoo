---
title: Ainestra Cloud
sidebar_label: Ainestra Cloud
sidebar_position: 60
description: 'Evaluate Claude, GPT, DeepSeek, GLM, and Kimi models through Ainestra Cloud using promptfoo with OpenAI-compatible or Anthropic-compatible endpoints.'
---

# Ainestra Cloud

[Ainestra Cloud](https://ainestracloud.com/?utm_source=promptfoo&utm_medium=integration&utm_campaign=provider-docs) provides a unified multi-protocol API gateway (`https://api.ainestracloud.com/v1`) serving models across Anthropic Claude, OpenAI GPT, DeepSeek, Zhipu GLM, Moonshot Kimi, and multimodal image generation under a single API key.

Because Ainestra Cloud implements the standard OpenAI and Anthropic API wire formats, use promptfoo's built-in [OpenAI provider](/docs/providers/openai/) or [Anthropic provider](/docs/providers/anthropic/) with `apiBaseUrl` and `apiKeyEnvar`.

## Setup

1. Create an API key at [Ainestra Cloud](https://ainestracloud.com/?utm_source=promptfoo&utm_medium=integration&utm_campaign=provider-docs) (see the [API documentation](https://docs.ainestracloud.com/?utm_source=promptfoo&utm_medium=integration&utm_campaign=provider-docs)).
2. Export your key as `AINESTRA_API_KEY`:

```bash
export AINESTRA_API_KEY=your_api_key_here
```

## Chat Completions (OpenAI-compatible)

Point `openai:chat:<model>` at `https://api.ainestracloud.com/v1` and set `apiKeyEnvar: AINESTRA_API_KEY`:

```yaml
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
providers:
  - id: openai:chat:deepseek-v4-pro
    config:
      apiBaseUrl: https://api.ainestracloud.com/v1
      apiKeyEnvar: AINESTRA_API_KEY
      temperature: 0.2
      max_tokens: 1024

  - id: openai:chat:claude-fable-5
    config:
      apiBaseUrl: https://api.ainestracloud.com/v1
      apiKeyEnvar: AINESTRA_API_KEY
      max_tokens: 1024

  - id: openai:chat:gpt-5.6-sol
    config:
      apiBaseUrl: https://api.ainestracloud.com/v1
      apiKeyEnvar: AINESTRA_API_KEY
      max_tokens: 1024

  - id: openai:chat:glm-5.2
    config:
      apiBaseUrl: https://api.ainestracloud.com/v1
      apiKeyEnvar: AINESTRA_API_KEY

  - id: openai:chat:kimi-k3
    config:
      apiBaseUrl: https://api.ainestracloud.com/v1
      apiKeyEnvar: AINESTRA_API_KEY
```

## Image Generation (OpenAI-compatible)

Use `openai:image:<model>` with the same `apiBaseUrl` and `apiKeyEnvar`:

```yaml
providers:
  - id: openai:image:gpt-image-2.6
    config:
      apiBaseUrl: https://api.ainestracloud.com/v1
      apiKeyEnvar: AINESTRA_API_KEY
```

## Anthropic Messages

For Claude models via native Anthropic Messages (`/v1/messages`), configure the [Anthropic provider](/docs/providers/anthropic/) with `apiBaseUrl: https://api.ainestracloud.com`:

```yaml
providers:
  - id: anthropic:messages:claude-opus-4-8
    config:
      apiBaseUrl: https://api.ainestracloud.com
      apiKeyEnvar: AINESTRA_API_KEY
      max_tokens: 1024
```

## Public Models

Inspect live public models and pricing without signing in at `https://api.ainestracloud.com/api/v1/pricing/public` or view the [Ainestra Cloud documentation](https://docs.ainestracloud.com/?utm_source=promptfoo&utm_medium=integration&utm_campaign=provider-docs).
