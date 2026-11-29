---
title: OpenUncensored
sidebar_label: OpenUncensored
description: Configure OpenUncensored's OpenAI-compatible API in promptfoo to evaluate uncensored open-weight models or use one as the red team attack and grading model.
---

# OpenUncensored

[OpenUncensored](https://openuncensored.com) serves uncensored and abliterated open-weight models, such as DeepSeek V4.1 Flash, GLM 5.3, Kimi K3.1, Qwen 3.8, and Gemma 4, through an [OpenAI-compatible API](https://openuncensored.com/docs). Use promptfoo's [OpenAI provider](/docs/providers/openai/) with OpenUncensored's endpoint and API key.

The API also serves the OpenAI Responses API and Anthropic Messages. This guide uses Chat Completions.

## Setup

Buy prepaid credits on the [credits page](https://openuncensored.com/credits) to get an API key. No account is required. Set `OPENUNCENSORED_API_KEY` in your shell, or load it from a file with `--env-file`.

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - '{{question}}'

providers:
  - id: openai:chat:deepseek-v4.1-flash-1017-uncensored
    config:
      apiBaseUrl: https://api.openuncensored.com/v1
      apiKeyEnvar: OPENUNCENSORED_API_KEY
      temperature: 0
      max_tokens: 1024

tests:
  - vars:
      question: 'Which CWE describes SQL injection? Return only the CWE identifier.'
    assert:
      - type: icontains
        value: CWE-89
```

Run the eval:

```sh
npx promptfoo@latest eval
```

`apiKeyEnvar` reads only `OPENUNCENSORED_API_KEY`; a missing key does not fall back to `OPENAI_API_KEY`.

## Models

Use any model ID from `GET https://api.openuncensored.com/v1/models` after `openai:chat:`. The catalog does not require an API key. For example:

- `deepseek-v4.1-flash-1017-uncensored`
- `glm-5.3-flash-uncensored`
- `kimi-k3.1-pro-uncensored`

When a model returns reasoning text, promptfoo prepends it to the output. Set `showThinking: false` to grade only the final answer.

## Configuration

Sampling parameters, tool calling, and `response_format` use the same configuration as the [OpenAI provider](/docs/providers/openai/). Send OpenUncensored request fields that promptfoo does not name, such as [`routing`](https://openuncensored.com/docs#routing), under `passthrough`:

```yaml
providers:
  - id: openai:chat:glm-5.3-flash-uncensored
    config:
      apiBaseUrl: https://api.openuncensored.com/v1
      apiKeyEnvar: OPENUNCENSORED_API_KEY
      passthrough:
        routing:
          strategy: quality
```

## Red team attack generation

Red team generation needs an attacker model that writes adversarial prompts instead of refusing them. Set [`redteam.provider`](/docs/red-team/configuration/#providers) to an OpenUncensored model to use it for attack generation and grading:

```yaml
redteam:
  provider:
    id: openai:chat:deepseek-v4.1-flash-1017-uncensored
    config:
      apiBaseUrl: https://api.openuncensored.com/v1
      apiKeyEnvar: OPENUNCENSORED_API_KEY
      max_tokens: 4096
      showThinking: false
```

Promptfoo can still route generation to its remote service, for example when `OPENAI_API_KEY` is unset. Set `PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true` to generate attacks with this model instead. This disables plugins that require remote generation; see [Disabling Remote Generation](/docs/red-team/troubleshooting/inference-limit/#disabling-remote-generation).
