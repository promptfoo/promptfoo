---
title: Heabsy
sidebar_label: Heabsy
sidebar_position: 60
description: Configure Heabsy chat models in promptfoo using the OpenAI-compatible provider, with a dedicated API key, reasoning settings, and limits on output tokens.
---

# Heabsy

[Heabsy](https://heabsy.com) serves open-weight and partner models through an [OpenAI-compatible API](https://api.heabsy.com/docs). Use promptfoo's [OpenAI provider](/docs/providers/openai/) with Heabsy's endpoint and API key.

Heabsy is operated by FEYA, s.r.o. Prompts and completions for the models Heabsy runs on its own hardware are not kept in request logs; partner models are marked as such in the [model catalog](https://heabsy.com/models). See the [privacy policy](https://heabsy.com/privacy) and [terms of service](https://heabsy.com/terms).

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
      omitDefaults: true
      temperature: 0
      max_tokens: 4096
      showThinking: false
      passthrough:
        reasoning_effort: low
```

`apiBaseUrl` overrides OpenAI endpoint environment variables. `apiKeyEnvar` selects only `HEABSY_API_KEY`; a missing key does not fall back to `OPENAI_API_KEY`. The empty `OpenAI-Organization` header overrides any inherited `OPENAI_ORGANIZATION` value.

## Configuration

- `omitDefaults: true` omits promptfoo's default output limit and temperature. Explicit settings and `OPENAI_MAX_TOKENS` / `OPENAI_TEMPERATURE` still apply.
- Use `max_tokens` to cap output, including reasoning tokens. Increase it if reasoning uses up the budget before an answer appears.
- Put `reasoning_effort` under `passthrough` to send it regardless of model-name detection. Accepted levels differ by model; for example `qwen38` takes `none`, `low`, `medium` and `xhigh`, and `none` turns reasoning off.
- Reasoning text comes back in `message.reasoning`. `showThinking: false` keeps it out of the answer used by assertions.

Check the [model catalog](https://heabsy.com/models) or `GET https://api.heabsy.com/v1/models` for current model IDs and prices.

## Example

The [provider-heabsy example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-heabsy) compares two Heabsy chat models with the same API key.
