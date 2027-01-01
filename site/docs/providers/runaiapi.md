---
title: RunAIAPI
sidebar_label: RunAIAPI
sidebar_position: 60
description: Configure RunAIAPI chat and coding models in Promptfoo using the OpenAI-compatible provider, covering base URL, API key scoping, and multi-model evaluation.
---

# RunAIAPI

Use the [OpenAI provider](/docs/providers/openai/) with [RunAIAPI](https://runaiapi.com/docs) to compare chat models using a single gateway key.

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
      max_completion_tokens: 512
```

`apiBaseUrl` routes requests to RunAIAPI's `/api/v1/chat/completions` endpoint. `apiKeyEnvar` binds strictly to `RUNAIAPI_API_KEY` without falling back to the default OpenAI key environment variable, and setting an empty `OpenAI-Organization` header prevents any inherited organization header from being forwarded.

Claude uses `max_tokens`. For GPT-5.4, set `max_completion_tokens` to cap output, including reasoning tokens.

## Model Discovery & Pricing

See the [model list and rates](https://runaiapi.com/docs) before running an eval. The [provider-runaiapi example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-runaiapi) compares Claude and DeepSeek.
