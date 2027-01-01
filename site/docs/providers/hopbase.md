---
title: HopBase
sidebar_label: HopBase
description: Configure HopBase in Promptfoo with the OpenAI-compatible and Anthropic Messages providers to compare GPT, Claude, GLM, and other models from one base URL.
sidebar_position: 42
---

# HopBase

[HopBase](https://hop-base.com/en/docs) supports [OpenAI Chat Completions](/docs/providers/openai/) and [Anthropic Messages](/docs/providers/anthropic/) on the same host. The providers use different base paths.

## Setup

Create keys in the [HopBase console](https://api.hop-base.com/login). Check `GET https://api.hop-base.com/v1/models` with each key to verify its [model groups](https://hop-base.com/en/docs/reference/models). Set `HOPBASE_GPT_API_KEY`, `HOPBASE_GLM_API_KEY` and `HOPBASE_CLAUDE_API_KEY` in your shell, using the same value only if the key allows those groups. For Claude, check that the group permits [Messages API access](https://hop-base.com/en/docs/protocols/anthropic-sdk).

## Comparing models

```yaml
providers:
  - id: openai:chat:gpt-6.1-sol
    config:
      apiBaseUrl: https://api.hop-base.com/v1
      apiKeyEnvar: HOPBASE_GPT_API_KEY
      headers:
        OpenAI-Organization: ''
      omitDefaults: true
      max_completion_tokens: 512
  - id: openai:chat:glm-5.3
    config:
      apiBaseUrl: https://api.hop-base.com/v1
      apiKeyEnvar: HOPBASE_GLM_API_KEY
      headers:
        OpenAI-Organization: ''
      omitDefaults: true
      max_tokens: 1024
      showThinking: false
```

Use `max_completion_tokens` for GPT-6.1 Sol and `max_tokens` for GLM-5.3. Raise the GLM limit if reasoning uses the budget before the answer appears. The empty organization header prevents forwarding `OPENAI_ORGANIZATION`.

## Anthropic Messages API

To test Claude models through the native Messages API, set `apiBaseUrl` on the Anthropic provider. The base URL has no `/v1` suffix:

```yaml
providers:
  - id: anthropic:messages:claude-sonnet-5-5
    env:
      ANTHROPIC_CUSTOM_HEADERS: ''
    config:
      apiBaseUrl: https://api.hop-base.com
      apiKeyEnvar: HOPBASE_CLAUDE_API_KEY
      max_tokens: 512
      thinking:
        type: between_tools
      showThinking: false
```

The empty `ANTHROPIC_CUSTOM_HEADERS` value keeps headers meant for another Anthropic endpoint out of HopBase requests. Claude Sonnet 5.5 thinks by default, and thinking tokens count toward `max_tokens`. `thinking: { type: between_tools }` skips up-front thinking for short, tool-free answers; to keep thinking on, remove it and raise `max_tokens`. `showThinking: false` excludes thinking text from the answer used by assertions.

## Grading

[Set the grader](/docs/configuration/expected-outputs/model-graded/#overriding-the-llm-grader) in `defaultTest.options.provider` to route `llm-rubric` through HopBase. Copy the entire GPT provider entry, including its endpoint and named key.

## Example

The [provider-hopbase example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-hopbase) compares GPT-6.1 Sol, GLM-5.3, and Claude Sonnet 5.5 and uses the GPT key for grading.
