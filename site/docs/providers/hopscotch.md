---
title: Hopscotch
sidebar_label: Hopscotch
sidebar_position: 60
description: 'Use Promptfoo to evaluate models through Hopscotch, an OpenAI-compatible LLM router, with the OpenAI provider, apiBaseUrl, and pinned provider/model IDs.'
---

# Hopscotch

Set `HOPSCOTCH_API_KEY` to a Hopscotch key in your environment. Use the [OpenAI chat provider](/docs/providers/openai/#connection-settings) with the [Hopscotch gateway](https://docs.hopscotchlabs.ai/integrations/overview) and a model ID from `GET https://api.hopscotchlabs.ai/v1/models`.

```yaml
providers:
  - id: openai:chat:z-ai/glm-5.3
    config:
      apiBaseUrl: https://api.hopscotchlabs.ai/v1
      apiKeyEnvar: HOPSCOTCH_API_KEY
      headers:
        OpenAI-Organization: ''
      max_tokens: 1024
      showThinking: false
```

Keep the provider prefix after `openai:chat:`. Promptfoo sends `z-ai/glm-5.3` as the model ID. A bare ID can trigger `400 model_id_not_pinned`. The output limit includes reasoning tokens. Raise it if the model runs out of tokens before answering. `showThinking: false` excludes separate reasoning text from the answer you grade.

To use Hopscotch for `llm-rubric`, [set the grader](/docs/configuration/expected-outputs/model-graded/#overriding-the-llm-grader) separately in `defaultTest.options.provider` with the same chat configuration.

For [`similar` assertions](/docs/configuration/expected-outputs/similar/), check that your account supports `/v1/embeddings` and the chosen model before using this example. Otherwise, configure a separate embedding provider.

```yaml
defaultTest:
  options:
    provider:
      embedding:
        id: openai:embedding:cohere/embed-english-v3.0
        config:
          apiBaseUrl: https://api.hopscotchlabs.ai/v1
          apiKeyEnvar: HOPSCOTCH_API_KEY
          headers:
            OpenAI-Organization: ''
```
