---
title: MartLLM
sidebar_label: MartLLM
sidebar_position: 60
description: Configure MartLLM chat models in promptfoo using the OpenAI-compatible provider, with a dedicated API key variable and model IDs from MartLLM's catalog.
---

# MartLLM

[MartLLM](https://martllm.com/) serves chat models from many model makers through one [OpenAI-compatible API](https://martllm.com/docs/openai-sdk). Use promptfoo's [OpenAI provider](/docs/providers/openai/) with MartLLM's endpoint and API key.

MartLLM documents its data handling in its [privacy policy](https://martllm.com/privacy) and [terms of service](https://martllm.com/terms).

## Setup

Create a key at [martllm.com](https://martllm.com/signup) and set `MARTLLM_API_KEY` in your shell, or load it from a file with `--env-file`.

```yaml
providers:
  - id: openai:chat:deepseek/deepseek-v4.1-flash
    config:
      apiBaseUrl: https://api.martllm.com/v1
      apiKeyEnvar: MARTLLM_API_KEY
      headers:
        OpenAI-Organization: ''
      omitDefaults: true
      max_tokens: 4096
```

`apiBaseUrl` overrides OpenAI endpoint environment variables. `apiKeyEnvar` selects only `MARTLLM_API_KEY`; a missing key does not fall back to `OPENAI_API_KEY`. The empty `OpenAI-Organization` header overrides any inherited `OPENAI_ORGANIZATION` value.

## Configuration

- Model IDs are `maker/model`, for example `deepseek/deepseek-v4.1-flash` or `moonshotai/kimi-k3`. Keep the `openai:chat:` prefix so requests go to the Chat Completions endpoint.
- `omitDefaults: true` omits promptfoo's default output limit and temperature. Explicit settings and `OPENAI_MAX_TOKENS` / `OPENAI_TEMPERATURE` still apply. Leave temperature unset when a model requires its own default.
- Use `max_tokens` to cap output, including reasoning tokens. Increase it if a reasoning model uses the budget before an answer appears.

Check the [model catalog](https://martllm.com/models) for current IDs and supported features.

## Example

The [provider-martllm example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-martllm) compares two chat models with the same API key.
