---
title: GMI Cloud
sidebar_label: GMI Cloud
sidebar_position: 60
description: Configure the OpenAI chat provider for GMI Cloud Inference Engine, select a model, and check structured JSON responses with a support ticket routing example.
---

# GMI Cloud

Set `GMI_API_KEY` in your environment and use the [OpenAI chat provider](/docs/providers/openai/) with a model ID available to your GMI Cloud account.

```yaml
providers:
  - id: openai:chat:Qwen/Qwen3.8-Flash
    config:
      apiBaseUrl: https://api.gmi-serving.com/v1
      apiKeyEnvar: GMI_API_KEY
      headers:
        OpenAI-Organization: ''
```

The empty header prevents forwarding an inherited OpenAI organization ID. To use `json_schema` as the response format, select a model that supports structured outputs. The [ticket routing example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-gmi-cloud) compares two models against the same schema and expected values.

See the [Inference Engine API reference](https://docs.gmicloud.ai/inference-engine/api-reference/llm-api-reference) for supported settings.
