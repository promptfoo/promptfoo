---
title: Hopscotch
sidebar_label: Hopscotch
sidebar_position: 60
description: 'Use Promptfoo to evaluate models through Hopscotch, an OpenAI-compatible LLM router, with the OpenAI provider, apiBaseUrl, and pinned provider/model IDs.'
---

# Hopscotch

[Hopscotch](https://hopscotchlabs.ai) is an OpenAI-compatible LLM router that serves models from many providers through one API key. Use the [OpenAI provider](/docs/providers/openai/) with `apiBaseUrl` set to the Hopscotch `/v1` root:

```yaml
providers:
  - id: openai:chat:z-ai/glm-5.3
    config:
      apiBaseUrl: https://api.hopscotchlabs.ai/v1
      apiKeyEnvar: HOPSCOTCH_API_KEY
      headers:
        OpenAI-Organization: ''
      max_tokens: 1024
```

Everything after `openai:chat:` is sent to Hopscotch unchanged as the model ID. IDs name the provider that serves the model, such as `z-ai/glm-5.3` or `anthropic/claude-sonnet-5-5`; a bare ID such as `gpt-4o-mini` returns a `400` with the code `model_id_not_pinned`. `GET https://api.hopscotchlabs.ai/v1/models` lists the IDs your key can use. Models that return reasoning, such as `z-ai/glm-5.3`, put it before the answer in the output; set `showThinking: false` to keep only the answer.

Keep `max_tokens` set: without an output limit, a request holds the model's full output limit against your account's spend cap until it finishes. To grade `llm-rubric` and other model-graded assertions through Hopscotch, [set the grader](/docs/configuration/expected-outputs/model-graded/#overriding-the-llm-grader) in `defaultTest.options.provider` with the same `config`.

Hopscotch also serves embedding models, so embedding-based assertions such as `similar` can use it too. Set an `openai:embedding:` provider with an embedding model ID such as `cohere/embed-english-v3.0`:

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

See the [Hopscotch integration docs](https://docs.hopscotchlabs.ai/integrations/overview) for the model ID format and the endpoints it serves.
