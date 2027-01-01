---
title: SinoGate
sidebar_label: SinoGate
sidebar_position: 60
description: Evaluate SinoGate chat models in promptfoo using the OpenAI-compatible provider with a custom base URL, a dedicated API key variable, and output token limits.
---

# SinoGate

Use the [OpenAI chat provider](/docs/providers/openai/#connection-settings) to compare models through SinoGate. Promptfoo appends `/chat/completions` to the gateway URL.

## Setup

Set `SINOGATE_API_KEY` to a SinoGate key in your environment. The example sends one question to four models, with each call billed separately.

## Configuration

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - 'Answer in one short sentence: {{question}}'

providers:
  - id: openai:chat:qwen4-max
    config: &sinogate
      apiBaseUrl: https://api.sinogate.ai/v1
      apiKeyEnvar: SINOGATE_API_KEY
      headers:
        OpenAI-Organization: ''
      omitDefaults: true
      max_tokens: 4096
      showThinking: false
  - id: openai:chat:glm-5.4
    config: *sinogate
  - id: openai:chat:deepseek-v4-1-flash-261017
    config: *sinogate
  - id: openai:chat:kimi-k3.1-pro
    config: *sinogate

tests:
  - vars:
      question: What is the capital of France?
    assert:
      - type: icontains
        value: Paris
```

Run `npx promptfoo@latest eval`. The shared `config` lets each model choose its sampling settings. Clear any `OPENAI_TEMPERATURE` override before running Kimi, since environment values still apply with `omitDefaults: true`.

## Model IDs

Copy the exact chat model ID from the [SinoGate catalog](https://sinogate.ai/models) after `openai:chat:`. You can also list models with `GET https://api.sinogate.ai/v1/models`.

## Additional resources

- [OpenAI-compatible gateway example](https://github.com/promptfoo/promptfoo/tree/main/examples/openai-compatible-gateway)
