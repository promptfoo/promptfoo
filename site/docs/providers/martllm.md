---
title: MartLLM
sidebar_label: MartLLM
sidebar_position: 60
description: 'Use MartLLM with promptfoo to evaluate chat and embedding models from an OpenAI-compatible API marketplace.'
---

# MartLLM

[MartLLM](https://martllm.com/) is an OpenAI-compatible API marketplace where third-party sellers offer chat, reasoning, image and embedding models under one key and endpoint. It follows the OpenAI API format, so shared request semantics are documented on the [OpenAI provider page](/docs/providers/openai/).

## Setup

1. Create a key at [martllm.com/dashboard/keys](https://martllm.com/dashboard/keys).
2. Set `MARTLLM_API_KEY`, or pass `apiKey` in the provider config.

```yaml
providers:
  - id: martllm:deepseek/deepseek-v4.1-flash
    config:
      apiBaseUrl: https://api.martllm.com/v1
```

Model ids are `vendor/model`, for example `deepseek/deepseek-v4.1-flash`, `openai/gpt-6.1-sol`, `google/gemini-3.1-pro-preview` and `moonshotai/kimi-k3`. The live catalog is at [martllm.com/models](https://martllm.com/models).

The provider uses its own base URL and key variable and ignores `OPENAI_API_HOST`, `OPENAI_API_BASE_URL` and `OPENAI_API_KEY`, so OpenAI settings do not redirect MartLLM traffic.
