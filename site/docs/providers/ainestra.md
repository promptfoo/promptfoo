---
title: Ainestra Cloud
sidebar_label: Ainestra Cloud
description: 'Evaluate models from Anthropic, OpenAI, DeepSeek, GLM, and Kimi through Ainestra Cloud using one OpenAI-compatible API key in promptfoo.'
---

# Ainestra Cloud

[Ainestra Cloud](https://ainestracloud.com/?utm_source=promptfoo&utm_medium=integration&utm_campaign=provider-docs) provides a unified OpenAI-compatible API gateway (`https://api.ainestracloud.com/v1`) giving access to models across Anthropic Claude, OpenAI GPT, DeepSeek, Zhipu GLM, Moonshot Kimi, and multimodal image generation behind a single API key.

Ainestra Cloud follows the OpenAI API format — see the [OpenAI provider documentation](/docs/providers/openai/) for shared request and parameter options.

## Setup

1. Create an API key at [Ainestra Cloud](https://ainestracloud.com/?utm_source=promptfoo&utm_medium=integration&utm_campaign=provider-docs) (see the [API documentation](https://docs.ainestracloud.com/?utm_source=promptfoo&utm_medium=integration&utm_campaign=provider-docs)).
2. Export your key as `AINESTRA_API_KEY`:

```bash
export AINESTRA_API_KEY=your_api_key_here
```

You can also pass `config.apiKey` or select a custom environment variable name with `config.apiKeyEnvar`. Ainestra Cloud does not fall back to `OPENAI_API_KEY` or generic `OPENAI_BASE_URL` settings.

## Configuration

Use any of the following provider ID formats:

- `ainestra:<model>` — defaults to Chat Completions (`/v1/chat/completions`)
- `ainestra:chat:<model>` — explicit Chat Completions (`/v1/chat/completions`)
- `ainestra:image:<model>` — OpenAI-compatible Images API (`/v1/images/generations`)

### Example

```yaml
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
providers:
  - id: ainestra:deepseek-v4-pro
    config:
      temperature: 0.2
      max_tokens: 1024

  - id: ainestra:claude-fable-5
    config:
      max_tokens: 1024

  - id: ainestra:gpt-5.6-sol
    config:
      max_tokens: 1024

  - id: ainestra:glm-5.2
  - id: ainestra:kimi-k3
```

### Custom Base URL or Env Variable

```yaml
providers:
  - id: ainestra:deepseek-v4-pro
    config:
      apiBaseUrl: https://proxy.example.com/v1
      apiKeyEnvar: MY_AINESTRA_KEY
```

## Public Models

Inspect live public models and pricing without signing in at `https://api.ainestracloud.com/api/v1/pricing/public` or view the [Ainestra Cloud documentation](https://docs.ainestracloud.com/?utm_source=promptfoo&utm_medium=integration&utm_campaign=provider-docs).
