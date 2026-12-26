---
title: OpenUncensored
sidebar_label: OpenUncensored
description: Evaluate open-weight chat models through the OpenUncensored API with Promptfoo. Choose a model, configure routing, and check the model's final answer.
sidebar_position: 60
---

# OpenUncensored

Use the [OpenAI chat provider](/docs/providers/openai/) with the [OpenUncensored API](https://openuncensored.com/docs). Set `OPENUNCENSORED_API_KEY` to a key from the [credits page](https://openuncensored.com/credits). Choose a chat model from the [public catalog](https://api.openuncensored.com/v1/models) and put its ID after `openai:chat:`.

```yaml title="promptfooconfig.yaml"
prompts:
  - 'Which CWE describes SQL injection? Return only the CWE identifier.'

providers:
  - id: openai:chat:deepseek-v4.1-flash-1017-uncensored
    config:
      apiBaseUrl: https://api.openuncensored.com/v1
      apiKeyEnvar: OPENUNCENSORED_API_KEY
      headers:
        OpenAI-Organization: ''
      showThinking: false

tests:
  - assert:
      - type: equals
        value: CWE-89
```

Run `npx promptfoo@latest eval`. If you stored the key in a file, add `--env-file .env`.

The key setting and empty organization header prevent Promptfoo from forwarding inherited OpenAI credentials. `showThinking: false` keeps separately returned reasoning out of the answer checked by the assertion.

## Configuration

To set [routing preferences](https://openuncensored.com/docs#routing), add the following under the provider's `config`.

```yaml
passthrough:
  routing:
    strategy: quality
```

## Red team attack generation

To select this model for generation and grading, copy the provider's `id` and `config` under [`redteam.provider`](/docs/red-team/configuration/#providers). Promptfoo may use its remote service when `OPENAI_API_KEY` is unset. To use the configured model, [disable remote generation](/docs/red-team/troubleshooting/inference-limit/#disabling-remote-generation). This also disables plugins that require the remote service.
