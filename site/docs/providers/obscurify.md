---
title: Obscurify.ai
sidebar_label: Obscurify.ai
sidebar_position: 61
description: Configure Obscurify.ai chat models in Promptfoo with the OpenAI-compatible provider, a dedicated API key variable, reasoning effort, and output token limits.
---

# Obscurify.ai

[Obscurify.ai](https://obscurify.ai/) offers an [OpenAI-compatible API](https://obscurify.ai/api-docs). Use Promptfoo's [OpenAI provider](/docs/providers/openai/) with Obscurify.ai's endpoint and API key.

Before sending sensitive inputs, check the selected model and hosting providers in the [model list](https://obscurify.ai/models). Review the [privacy policy](https://obscurify.ai/privacy) and [terms](https://obscurify.ai/terms) against your retention requirements.

## Setup

Create an API key on [Obscurify.ai](https://obscurify.ai/). Set `OBSCURIFY_API_KEY` in your shell or load it from a file with `--env-file`.

```yaml
providers:
  - id: openai:chat:deepseek/deepseek-v4-flash
    config:
      apiBaseUrl: https://obscurify.ai/v1
      apiKeyEnvar: OBSCURIFY_API_KEY
      headers:
        OpenAI-Organization: ''
      omitDefaults: true
      temperature: 0
      max_tokens: 2048
      showThinking: false
      passthrough:
        reasoning_effort: high
```

`apiBaseUrl` overrides OpenAI endpoint environment variables. `apiKeyEnvar` selects only `OBSCURIFY_API_KEY`; a missing key does not fall back to `OPENAI_API_KEY`. The empty `OpenAI-Organization` header overrides any inherited `OPENAI_ORGANIZATION` value.

## Configuration

- Copy the model ID from `GET https://obscurify.ai/v1/models` after `openai:chat:`. Check the [model list](https://obscurify.ai/models) for current prices and plan requirements.
- `omitDefaults: true` omits Promptfoo's default output limit and temperature. Explicit settings and `OPENAI_MAX_TOKENS` / `OPENAI_TEMPERATURE` still apply.
- Use `max_tokens` to cap output, including reasoning tokens. Increase it if reasoning uses up the budget before an answer appears.
- Put `reasoning_effort` under `passthrough` to send it regardless of model-name detection. Check which effort levels the selected model supports.
- `showThinking: false` keeps Promptfoo from prepending separate reasoning fields to the answer used by assertions.
- Tool calling works through the same endpoint on models that support tools; pass `tools` in the provider config as with the OpenAI provider.
