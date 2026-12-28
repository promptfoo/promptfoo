---
title: RunAIAPI
sidebar_label: RunAIAPI
description: Configure RunAIAPI chat and coding models in Promptfoo using the OpenAI-compatible provider, covering base URL, API key scoping, and multi-model evaluation.
---

# RunAIAPI

[RunAIAPI](https://runaiapi.com) is a pay-as-you-go unified AI API gateway serving 26 chat and coding models (Claude, GPT/Codex, Gemini, DeepSeek, Kimi, Qwen, GLM, and Grok) alongside 21 image, video, and TTS models through an [OpenAI-compatible API](https://runaiapi.com/docs). Use Promptfoo's [OpenAI provider](/docs/providers/openai/) with RunAIAPI's endpoint and API key.

RunAIAPI documents its data handling in its [privacy policy](https://runaiapi.com/privacy) and [terms of service](https://runaiapi.com/terms).

## Setup

Create an API key from the [RunAIAPI dashboard](https://runaiapi.com/dashboard) and set `RUNAIAPI_API_KEY` in your shell, or load it from a file with `--env-file`:

```bash
export RUNAIAPI_API_KEY=your_api_key_here
```

Then configure one or more models in `promptfooconfig.yaml`:

```yaml
providers:
  - id: openai:chat:claude-sonnet-5-6
    config:
      apiBaseUrl: https://runaiapi.com/api/v1
      apiKeyEnvar: RUNAIAPI_API_KEY
      headers:
        OpenAI-Organization: ''
      omitDefaults: true # Omit Promptfoo's default temperature for Claude 5.6
      max_tokens: 512
  - id: openai:chat:gpt-5.4
    config:
      apiBaseUrl: https://runaiapi.com/api/v1
      apiKeyEnvar: RUNAIAPI_API_KEY
      headers:
        OpenAI-Organization: ''
      temperature: 0
      max_completion_tokens: 512
```

`apiBaseUrl` routes requests to RunAIAPI's `/api/v1/chat/completions` endpoint. `apiKeyEnvar` binds strictly to `RUNAIAPI_API_KEY` without falling back to the default OpenAI key environment variable, and setting an empty `OpenAI-Organization` header prevents any inherited organization header from being forwarded.

## Model Discovery & Pricing

- Query `GET https://runaiapi.com/api/v1/models` with your Bearer token to list active models.
- Fetch the keyless public catalog and live per-token rates from [`https://runaiapi.com/pricing.json`](https://runaiapi.com/pricing.json) or inspect them on the [RunAIAPI pricing page](https://runaiapi.com/pricing).
- New accounts include `$0.20` welcome credit for testing, with prepaid pay-as-you-go top-ups starting at `$5` and no monthly subscription.
