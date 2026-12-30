---
title: Weflayr
sidebar_label: Weflayr
description: 'Compare a fixed model with a Weflayr routing strategy in Promptfoo. Configure the OpenAI chat provider with the gateway URL, API key variable, and call name.'
sidebar_position: 100
---

# Weflayr

[Weflayr](https://weflayr.com/) is a hosted, OpenAI-compatible AI gateway. It benchmarks candidate models on your own logged calls, then routes each request to the model that fits your quality and cost objective. Use the [OpenAI provider](/docs/providers/openai/) with `apiBaseUrl` set to the gateway. Use synthetic inputs or data you have permission to send and log.

```yaml
providers:
  - id: openai:chat:claude-opus-5-5
    config:
      apiBaseUrl: https://gateway.weflayr.com/v1
      apiKeyEnvar: WEFLAYR_API_KEY
      headers:
        OpenAI-Organization: ''
```

Create an API key with the **Gateway** scope in the [Weflayr app](https://app.weflayr.com) and export it as `WEFLAYR_API_KEY`. The key is sent as `Authorization: Bearer <key>`. See the [Weflayr quickstart](https://docs.weflayr.com/quickstart) for the account setup.

Set the model ID after `openai:chat:`.

- `openai:chat:claude-opus-5-5` calls a model by name. Check [`GET /v1/models`](https://docs.weflayr.com/api/gateway/models) for models available to your API key.
- `openai:chat:strategy/<slug>` uses the latest version of a [routing strategy](https://docs.weflayr.com/product/routing-strategies). Use `openai:chat:strategy/<slug>:<version>` to pin a version.

## Compare a routing strategy with a fixed model

Replace `production-default` with your strategy slug. Run the same test against both providers to compare their answers.

```yaml
providers:
  - id: openai:chat:claude-opus-5-5
    label: fixed-model
    config:
      apiBaseUrl: https://gateway.weflayr.com/v1
      apiKeyEnvar: WEFLAYR_API_KEY
      headers:
        OpenAI-Organization: ''
  - id: openai:chat:strategy/production-default
    label: routing-strategy
    config:
      apiBaseUrl: https://gateway.weflayr.com/v1
      apiKeyEnvar: WEFLAYR_API_KEY
      headers:
        OpenAI-Organization: ''

prompts:
  - 'What is the capital of {{country}}?'

tests:
  - vars:
      country: France
    assert:
      - type: icontains
        value: Paris
```

## Name your calls

Weflayr groups benchmarks by call name. Set `passthrough` to include the `weflayr` object in the request body.

```yaml
providers:
  - id: openai:chat:claude-opus-5-5
    config:
      apiBaseUrl: https://gateway.weflayr.com/v1
      apiKeyEnvar: WEFLAYR_API_KEY
      headers:
        OpenAI-Organization: ''
      passthrough:
        weflayr:
          call_name: answer_question
```
