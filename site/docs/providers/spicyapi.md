---
title: SpicyAPI
sidebar_label: SpicyAPI
sidebar_position: 60
description: Configure SpicyAPI chat and embedding models in promptfoo using the OpenAI-compatible provider, with output token limits and semantic similarity assertions.
---

# SpicyAPI

[SpicyAPI](https://spicyapi.ai/) serves chat and embedding models from Anthropic, OpenAI, Google, DeepSeek, xAI, Alibaba, Z.ai, and MiniMax through an [OpenAI-compatible API](https://docs.spicyapi.ai/docs/migrate-from-openai). Use promptfoo's [OpenAI provider](/docs/providers/openai/) with SpicyAPI's endpoint and API key.

SpicyAPI documents its data handling in its [privacy policy](https://spicyapi.ai/legal/privacy) and [terms of service](https://spicyapi.ai/legal/terms).

## Setup

Create an API key (`sk-spicy-...`) in the [SpicyAPI console](https://spicyapi.ai/console/keys) and set `SPICY_API_KEY` in your shell, or load it from a file with `--env-file`.

```yaml
providers:
  - id: openai:chat:deepseek/v4.1-flash/chat
    config:
      apiBaseUrl: https://api.spicyapi.ai/v1
      apiKeyEnvar: SPICY_API_KEY
      headers:
        OpenAI-Organization: ''
      temperature: 0
      max_tokens: 1024
```

`apiBaseUrl` overrides OpenAI endpoint environment variables. `apiKeyEnvar` selects only `SPICY_API_KEY`; a missing key does not fall back to `OPENAI_API_KEY`. The empty `OpenAI-Organization` header overrides any inherited `OPENAI_ORGANIZATION` value.

## Configuration

- SpicyAPI chat model IDs follow `<provider>/<model>/chat` (for example `deepseek/v4.1-flash/chat`, `anthropic/claude-sonnet-5.5/chat`, `openai/gpt-6.2-sol/chat`, or `alibaba/qwen-4-35b-a3b/chat`).
- Use `max_tokens` to cap output tokens. Increase it when evaluating reasoning-capable models so reasoning tokens do not exhaust the budget before an answer is returned.
- Standard OpenAI Chat Completions options (`temperature`, `top_p`, `stop`, `response_format`, `tools`, `tool_choice`) are forwarded as supported by the selected model.

Check the [model catalog](https://spicyapi.ai/models) or `GET https://api.spicyapi.ai/v1/models` for current model IDs. See the [OpenAI migration guide](https://docs.spicyapi.ai/docs/migrate-from-openai) for endpoint details and [pricing](https://spicyapi.ai/pricing) for current rates.

## Embeddings

Use SpicyAPI's OpenAI-compatible embedding models (such as `openai/text-embedding-3-small/embedding` or `openai/text-embedding-3-large/embedding`) for [similarity assertions](/docs/configuration/expected-outputs/similar/):

```yaml
defaultTest:
  options:
    provider:
      embedding:
        id: openai:embedding:openai/text-embedding-3-small/embedding
        config:
          apiBaseUrl: https://api.spicyapi.ai/v1
          apiKeyEnvar: SPICY_API_KEY
          headers:
            OpenAI-Organization: ''
```

## Example

The [provider-spicyapi example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-spicyapi) compares two SpicyAPI chat models and grades a similarity assertion using SpicyAPI embeddings with the same API key.
