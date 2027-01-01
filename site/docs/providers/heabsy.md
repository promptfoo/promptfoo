---
title: Heabsy
sidebar_label: Heabsy
sidebar_position: 60
description: Configure Heabsy chat models in promptfoo using the OpenAI-compatible provider, with a dedicated API key, reasoning settings, and limits on output tokens.
---

# Heabsy

[Heabsy](https://heabsy.com) serves open-weight and partner models through an [OpenAI-compatible API](https://api.heabsy.com/docs). Use promptfoo's [OpenAI provider](/docs/providers/openai/) with Heabsy's endpoint and API key.

Check the [model catalog](https://heabsy.com/models) before sending sensitive data. Heabsy's [privacy policy](https://heabsy.com/privacy) distinguishes models on its own hardware from partner-hosted models, which have different retention policies.

## Setup

Create a key at [platform.heabsy.com/keys](https://platform.heabsy.com/keys) and set `HEABSY_API_KEY` in your shell, or load it from a file with `--env-file`.

```yaml
providers:
  - id: openai:chat:qwen38
    config:
      apiBaseUrl: https://api.heabsy.com/v1
      apiKeyEnvar: HEABSY_API_KEY
      headers:
        OpenAI-Organization: ''
      temperature: 0
      max_tokens: 4096
      showThinking: false
      passthrough:
        reasoning_effort: low
```

`apiBaseUrl` overrides OpenAI endpoint environment variables. `apiKeyEnvar` selects only `HEABSY_API_KEY`; a missing key does not fall back to `OPENAI_API_KEY`. The empty `OpenAI-Organization` header overrides any inherited `OPENAI_ORGANIZATION` value.

## Configuration

- Use `max_tokens` to cap output, including reasoning tokens. Increase it if reasoning uses up the budget before an answer appears.
- Use `passthrough.reasoning_effort` to set reasoning effort even if promptfoo does not recognize the model ID. Check which levels your model accepts.
- Reasoning text comes back in `message.reasoning`. `showThinking: false` keeps it out of the answer used by assertions.

## Example

The [provider-heabsy example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-heabsy) compares two Heabsy chat models with the same API key.
