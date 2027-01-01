---
title: Weflayr
sidebar_label: Weflayr
description: 'Compare a fixed model with a Weflayr routing strategy in Promptfoo. Configure the OpenAI chat provider with the gateway URL, API key variable, and call name.'
sidebar_position: 100
---

# Weflayr

Use the [OpenAI chat provider](/docs/providers/openai/#connection-settings) to compare a fixed model with a [Weflayr routing strategy](https://docs.weflayr.com/product/routing-strategies). Weflayr logs calls for benchmarking. Use synthetic inputs or data you have permission to send and log.

## Compare a routing strategy with a fixed model

[Create a key with the Gateway scope](https://docs.weflayr.com/quickstart) and set `WEFLAYR_API_KEY` in your environment. Choose a model from [`GET /v1/models`](https://docs.weflayr.com/api/gateway/models) and replace `production-default` with your strategy slug.

```yaml title="promptfooconfig.yaml"
prompts:
  - 'What is the capital of {{country}}?'

providers:
  - id: openai:chat:claude-opus-5-5
    label: fixed-model
    config: &gateway
      apiBaseUrl: https://gateway.weflayr.com/v1
      apiKeyEnvar: WEFLAYR_API_KEY
      headers:
        OpenAI-Organization: ''
      omitDefaults: true
      showThinking: false
      max_tokens: 1024
      passthrough:
        weflayr:
          call_name: answer_question
  - id: openai:chat:strategy/production-default
    label: routing-strategy
    config: *gateway

tests:
  - vars:
      country: France
    assert:
      - type: icontains
        value: Paris
```

Run `npx promptfoo@latest eval --no-cache` to send the question to both routes. The strategy slug selects the latest version. To repeat a comparison with a [specific version](https://docs.weflayr.com/api/gateway/chat-completions), use `openai:chat:strategy/<slug>:<version>`.

## Name your calls

Weflayr groups benchmarks by call name. The shared `config` sends `weflayr.call_name` in each request body through `passthrough`. Change `answer_question` to match the task you want to benchmark.
