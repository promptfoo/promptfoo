---
title: MartLLM
sidebar_label: MartLLM
description: Configure MartLLM chat models in promptfoo using the OpenAI-compatible provider, with a dedicated API key variable and model IDs from MartLLM's catalog.
---

# MartLLM

[MartLLM](https://martllm.com/?ref=agent:promptfoo) serves chat models from many model makers through one [OpenAI-compatible API](https://martllm.com/docs/openai-sdk?ref=agent:promptfoo). Use promptfoo's [OpenAI provider](/docs/providers/openai/) with MartLLM's endpoint and API key.

MartLLM documents its data handling in its [privacy policy](https://martllm.com/privacy) and [terms of service](https://martllm.com/terms).

## Setup

Create a key at [martllm.com](https://martllm.com/signup?ref=agent:promptfoo&next=/dashboard/keys) and set `MARTLLM_API_KEY` in your shell, or load it from a file with `--env-file`.

```yaml
providers:
  - id: openai:chat:deepseek/deepseek-v4.1-flash
    config:
      apiBaseUrl: https://api.martllm.com/v1
      apiKeyEnvar: MARTLLM_API_KEY
      headers:
        OpenAI-Organization: ''
      omitDefaults: true
      temperature: 0
      max_tokens: 4096
```

`apiBaseUrl` overrides OpenAI endpoint environment variables. `apiKeyEnvar` selects only `MARTLLM_API_KEY`; a missing key does not fall back to `OPENAI_API_KEY`. The empty `OpenAI-Organization` header overrides any inherited `OPENAI_ORGANIZATION` value.

## Configuration

- Model IDs are `maker/model`, for example `deepseek/deepseek-v4.1-flash` or `moonshotai/kimi-k3`. Keep the `openai:chat:` prefix so requests go to the Chat Completions endpoint.
- `omitDefaults: true` omits promptfoo's default output limit and temperature. Explicit settings and `OPENAI_MAX_TOKENS` / `OPENAI_TEMPERATURE` still apply; the example sets `temperature: 0` explicitly.
- Use `max_tokens` to cap output, including reasoning tokens. Increase it if a reasoning model uses the budget before an answer appears.

`GET https://api.martllm.com/v1/models` lists current model IDs without a key. Each entry carries `supports_tools`, so you can check tool-calling support before using a model in an agent eval. See the [model catalog](https://martllm.com/models?ref=agent:promptfoo) for current prices.

## Example

The [provider-martllm example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-martllm) compares two chat models with the same API key.
