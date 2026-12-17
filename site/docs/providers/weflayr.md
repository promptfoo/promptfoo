---
title: Weflayr
sidebar_label: Weflayr
description: 'Use Promptfoo to evaluate models and routing strategies served by the Weflayr AI gateway, with the OpenAI provider and apiBaseUrl'
---

# Weflayr

[Weflayr](https://weflayr.com/) is a hosted, OpenAI-compatible AI gateway. It benchmarks candidate models on your own logged calls, then routes each request to the model that fits your quality and cost objective. Use the [OpenAI provider](/docs/providers/openai/) with `apiBaseUrl` set to the gateway:

```yaml
providers:
  - id: openai:chat:claude-opus-5-5
    config:
      apiBaseUrl: https://gateway.weflayr.com/v1
      apiKeyEnvar: WEFLAYR_API_KEY
```

Create an API key with the **Gateway** scope in the [Weflayr app](https://app.weflayr.com) and export it as `WEFLAYR_API_KEY`. The key is sent as `Authorization: Bearer <key>`. See the [Weflayr quickstart](https://docs.weflayr.com/quickstart) for the account setup.

Everything after `openai:chat:` is passed to Weflayr unchanged as the model ID:

- `openai:chat:claude-opus-5-5` or `openai:chat:gpt-6-luna` calls a model by name, as [`GET /v1/models`](https://docs.weflayr.com/api/gateway/models) lists them
- `openai:chat:strategy/<slug>` sends the call to a [routing strategy](https://docs.weflayr.com/concepts/routing), and `strategy/<slug>:<version>` pins one version of it

## Compare a routing strategy with a fixed model

List a strategy and a model as two providers to check that routing keeps the quality of the model you use today:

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
```

## Name your calls

Weflayr sets up benchmarks per call name. Send one with `passthrough`, which adds the `weflayr` object to the request body:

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
