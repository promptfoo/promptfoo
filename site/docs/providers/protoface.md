---
title: Protoface
sidebar_label: Protoface
description: Evaluate DeepSeek V4.1 Flash through Protoface in Promptfoo using the OpenAI-compatible provider, with API-key setup, reasoning controls, and JSON assertions.
sidebar_position: 50
---

# Protoface

[Protoface](https://www.protoface.com) provides an OpenAI-compatible LLM API. Use Promptfoo's [OpenAI provider](/docs/providers/openai/) with Protoface's base URL and API key.

## Setup

Create a key in the [Protoface dashboard](https://app.protoface.com/api-keys). LLM access requires a credit top-up or paid plan payment and sufficient credits for requests. Set `PROTOFACE_API_KEY` in your environment, or load it from a local file with `--env-file`.

```yaml
providers:
  - id: openai:chat:deepseek/deepseek-v4.1-flash-1214
    label: Protoface DeepSeek V4.1 Flash
    config:
      apiBaseUrl: https://llm.protoface.com/v1
      apiKeyEnvar: PROTOFACE_API_KEY
      headers:
        OpenAI-Organization: ''
      temperature: 0
      max_tokens: 128
      showThinking: false
      passthrough:
        reasoning_effort: none
```

`apiKeyEnvar` selects `PROTOFACE_API_KEY` rather than an inherited `OPENAI_API_KEY`. The empty organization header prevents an inherited `OPENAI_ORGANIZATION` value from being sent to Protoface.

## Reasoning and model selection

Put `reasoning_effort` under `passthrough` so it is sent regardless of Promptfoo's model-name detection. The example disables thinking for short classification outputs. For thinking tasks, choose a supported effort and increase `max_tokens`: reasoning tokens count toward the output limit. `showThinking: false` excludes reasoning text from the answer used by assertions; it does not disable thinking at the API.

Use `GET https://llm.protoface.com/v1/models` with your API key to retrieve current model IDs. See the [LLM quickstart](https://docs.protoface.com/guides/llm-inference) for supported parameters and the [DeepSeek V4.1 Flash model page](https://www.protoface.com/models/deepseek-deepseek-v4.1-flash-1214) for current pricing.

## Example

The [provider-protoface example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-protoface) classifies support tickets and checks the returned JSON schema and expected labels without a separate grading model.

```bash
npx promptfoo@latest init --example provider-protoface
cd provider-protoface
npx promptfoo@latest eval
```
