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
```

Create an API key with the **Gateway** scope in the [Weflayr app](https://app.weflayr.com) and export it as `WEFLAYR_API_KEY`. The key is sent as `Authorization: Bearer <key>`. See the [Weflayr quickstart](https://docs.weflayr.com/quickstart) for the account setup.

Set the model ID after `openai:chat:`.

- `openai:chat:claude-opus-5-5` or `openai:chat:gpt-6-luna` calls a model by name, as [`GET /v1/models`](https://docs.weflayr.com/api/gateway/models) lists them
- `openai:chat:strategy/<slug>` sends the call to a [routing strategy](https://docs.weflayr.com/concepts/routing), and `strategy/<slug>:<version>` pins one version of it

## Compare a routing strategy with a fixed model

Replace `production-default` with your strategy slug. Run the same test against both providers to compare their answers.

```yaml
providers:
  - id: openai:chat:claude-opus-5-5
    label: fixed-model
    config:
      apiBaseUrl: https://gateway.weflayr.com/v1
      apiKeyEnvar: WEFLAYR_API_KEY
  - id: openai:chat:strategy/production-default
    label: routing-strategy
    config:
      apiBaseUrl: https://gateway.weflayr.com/v1
      apiKeyEnvar: WEFLAYR_API_KEY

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
      passthrough:
        weflayr:
          call_name: answer_question
```
