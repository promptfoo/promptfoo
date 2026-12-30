---
title: SinoGate
sidebar_label: SinoGate
sidebar_position: 60
description: Evaluate SinoGate chat models in promptfoo using the OpenAI-compatible provider with a custom base URL, a dedicated API key variable, and output token limits.
---

# SinoGate

[SinoGate](https://sinogate.ai) is an OpenAI-compatible API gateway for Chinese foundation models, including DeepSeek, Qwen, GLM, and Kimi. Use promptfoo's [OpenAI provider](/docs/providers/openai/) with SinoGate's base URL and API key.

## Setup

Create a SinoGate API key and set it in the `SINOGATE_API_KEY` environment variable:

```sh
export SINOGATE_API_KEY=sk-sg-...
```

## Configuration

Configure the provider in `promptfooconfig.yaml`:

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - 'Answer in one short sentence: {{question}}'

providers:
  - id: openai:chat:qwen4-max
    config:
      apiBaseUrl: https://api.sinogate.ai/v1
      apiKeyEnvar: SINOGATE_API_KEY
      headers:
        OpenAI-Organization: ''
  - id: openai:chat:glm-5.4
    config:
      apiBaseUrl: https://api.sinogate.ai/v1
      apiKeyEnvar: SINOGATE_API_KEY
      headers:
        OpenAI-Organization: ''
  - id: openai:chat:deepseek-v4-1-flash-261017
    config:
      apiBaseUrl: https://api.sinogate.ai/v1
      apiKeyEnvar: SINOGATE_API_KEY
      headers:
        OpenAI-Organization: ''
  - id: openai:chat:kimi-k3.1-pro
    config:
      apiBaseUrl: https://api.sinogate.ai/v1
      apiKeyEnvar: SINOGATE_API_KEY
      headers:
        OpenAI-Organization: ''

tests:
  - vars:
      question: What is the capital of France?
    assert:
      - type: icontains
        value: Paris
```

Run the evaluation:

```sh
npx promptfoo@latest eval
```

`apiBaseUrl` is `https://api.sinogate.ai/v1`; promptfoo appends `/chat/completions` when sending chat requests. `apiKeyEnvar` reads the key only from the named variable and does not fall back to `OPENAI_API_KEY`. Use the model ID exactly as listed by SinoGate after `openai:chat:`.

## Model IDs

Available model IDs are listed by `GET https://api.sinogate.ai/v1/models` or on the [SinoGate models page](https://sinogate.ai/models). The catalog changes over time; use the exact chat model ID from the current list.

```sh
curl https://api.sinogate.ai/v1/models
```

## Additional resources

- [OpenAI provider: connection settings](/docs/providers/openai/#connection-settings)
- [OpenAI-compatible gateway example](https://github.com/promptfoo/promptfoo/tree/main/examples/openai-compatible-gateway)
