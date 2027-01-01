---
title: Straitly
sidebar_label: Straitly
sidebar_position: 60
description: Use the OpenAI chat provider in Promptfoo to evaluate models hosted by Straitly. Configure the endpoint, API key, and model ID and run this sample eval.
---

# Straitly

Use Promptfoo's [OpenAI provider](/docs/providers/openai/) with the [Straitly API](https://straitly.ai/docs/quickstart). [Create an API key](https://straitly.ai/app) and set `STRAITLY_API_KEY` in your shell or load it with `--env-file`.

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - 'Return the first letter of each word in "{{topic}}" as uppercase initials only.'

providers:
  - id: openai:chat:claude-sonnet-5-5
    config:
      apiBaseUrl: https://api.straitly.ai/v1
      apiKeyEnvar: STRAITLY_API_KEY
      headers:
        OpenAI-Organization: ''
      omitDefaults: true
      showThinking: false

tests:
  - vars:
      topic: prompt caching
    assert:
      - type: equals
        value: PC
```

Run `npx promptfoo@latest eval`. The assertion checks the final answer without separate reasoning text. The empty header prevents forwarding an inherited OpenAI organization ID. `omitDefaults` skips Promptfoo’s built-in temperature and output limit. Explicit settings, including `OPENAI_TEMPERATURE` and `OPENAI_MAX_TOKENS`, still apply.

To use Straitly for model-graded assertions such as `llm-rubric`, copy the provider entry (including `config`) to `defaultTest.options.provider`.

Choose an ID from the [model catalog](https://straitly.ai/models) and review the [privacy policy](https://straitly.ai/privacy) before sending evaluation data.
