---
title: SpicyAPI
sidebar_label: SpicyAPI
sidebar_position: 60
description: Configure SpicyAPI chat and embedding models in promptfoo using the OpenAI-compatible provider, with output token limits and semantic similarity assertions.
---

# SpicyAPI

Use the [OpenAI provider](/docs/providers/openai/) with [SpicyAPI](https://docs.spicyapi.ai/docs/migrate-from-openai) to run chat models and grade their answers with embeddings.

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
      showThinking: false
      passthrough:
        reasoning_effort: none
```

`apiBaseUrl` overrides OpenAI endpoint environment variables. `apiKeyEnvar` selects only `SPICY_API_KEY`; a missing key does not fall back to `OPENAI_API_KEY`. The empty `OpenAI-Organization` header overrides any inherited `OPENAI_ORGANIZATION` value.

## Configuration

Choose a model ID ending in `/chat` from the [catalog](https://spicyapi.ai/models). Check each model's supported parameters. SpicyAPI may ignore unsupported sampling settings or adjust values to the nearest supported level.

For short answers, the example sets `reasoning_effort` to `none` through `passthrough` and uses `showThinking: false` to keep reasoning out of the graded answer. If you enable reasoning, allow enough `max_tokens` for both reasoning and the answer.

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
