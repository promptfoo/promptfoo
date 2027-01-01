---
title: Ainestra Cloud
sidebar_label: Ainestra Cloud
sidebar_position: 60
description: Compare DeepSeek, Claude and GPT with Ainestra Cloud in promptfoo. Configure Chat Completions, generate images and use the native Anthropic Messages endpoint.
---

# Ainestra Cloud

Use the [OpenAI provider](/docs/providers/openai/) for Chat Completions or image generation and the [Anthropic provider](/docs/providers/anthropic/) for Messages.

## Setup

Set `AINESTRA_API_KEY` to a key from [Ainestra Cloud](https://ainestracloud.com/). Check the [API documentation](https://docs.ainestracloud.com/) for the protocol and model IDs available to your key. If your key uses multiple groups, include the route slug in the model ID, for example `openai:chat:<route_slug>/<model>`.

## Chat Completions (OpenAI-compatible)

Point `openai:chat:<model>` at `https://api.ainestracloud.com/v1` and set `apiKeyEnvar: AINESTRA_API_KEY`:

```yaml
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
providers:
  - id: openai:chat:deepseek-v4-pro
    config:
      apiBaseUrl: https://api.ainestracloud.com/v1
      apiKeyEnvar: AINESTRA_API_KEY
      headers:
        OpenAI-Organization: ''
      showThinking: false
      temperature: 0.2
      max_tokens: 1024

  - id: openai:chat:claude-fable-5
    config:
      apiBaseUrl: https://api.ainestracloud.com/v1
      apiKeyEnvar: AINESTRA_API_KEY
      headers:
        OpenAI-Organization: ''
      showThinking: false
      max_tokens: 1024

  - id: openai:chat:gpt-5.6-sol
    config:
      apiBaseUrl: https://api.ainestracloud.com/v1
      apiKeyEnvar: AINESTRA_API_KEY
      headers:
        OpenAI-Organization: ''
      showThinking: false
      max_completion_tokens: 1024
```

Use `max_tokens` for DeepSeek and Claude. GPT-5.6 uses `max_completion_tokens` instead. The [provider-ainestra example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-ainestra) compares the three models on the same prompts.

## Image Generation (OpenAI-compatible)

Use an API key with access to an [image group](https://docs.ainestracloud.com/en/images/openai-sync/).

```yaml
providers:
  - id: openai:image:gpt-image-2.6-sunburst
    config:
      apiBaseUrl: https://api.ainestracloud.com/v1
      apiKeyEnvar: AINESTRA_API_KEY
      headers:
        OpenAI-Organization: ''
```

## Anthropic Messages

For Claude models via native Anthropic Messages (`/v1/messages`), configure the [Anthropic provider](/docs/providers/anthropic/) with `apiBaseUrl: https://api.ainestracloud.com`:

```yaml
providers:
  - id: anthropic:messages:claude-opus-4-8
    env:
      ANTHROPIC_CUSTOM_HEADERS: ''
    config:
      apiBaseUrl: https://api.ainestracloud.com
      apiKeyEnvar: AINESTRA_API_KEY
      max_tokens: 1024
```

The base URL omits `/v1` because the Anthropic client appends `/v1/messages`. Clearing `ANTHROPIC_CUSTOM_HEADERS` prevents inherited headers from going to the gateway.
