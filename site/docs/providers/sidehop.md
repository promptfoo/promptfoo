---
title: Sidehop
sidebar_label: Sidehop
description: Configure Sidehop open and uncensored chat models in promptfoo using the OpenAI-compatible provider, for evals and for red team attack generation.
---

# Sidehop

[Sidehop](https://sidehop.com) serves open models, including [uncensored and abliterated ones](https://sidehop.com/uncensored-llm-api/), through an OpenAI-compatible API. Use promptfoo's [OpenAI provider](/docs/providers/openai/) with Sidehop's endpoint and API key.

Sidehop documents its data handling in its [privacy policy](https://sidehop.com/privacy/) and [terms](https://sidehop.com/terms/).

## Setup

Create an API key in your Sidehop account and set `SIDEHOP_API_KEY` in your shell, or load it from a file with `--env-file`.

```yaml
providers:
  - id: openai:chat:deepseek-v4.1-flash
    config:
      apiBaseUrl: https://api.sidehop.com/v1
      apiKeyEnvar: SIDEHOP_API_KEY
      headers:
        OpenAI-Organization: ''
      max_tokens: 4096
      showThinking: false
      passthrough:
        reasoning_effort: none
```

`apiKeyEnvar` selects only `SIDEHOP_API_KEY`; a missing key does not fall back to `OPENAI_API_KEY`. The empty `OpenAI-Organization` header overrides any inherited `OPENAI_ORGANIZATION` value.

## Configuration

- Put `reasoning_effort` under `passthrough` to send it regardless of model-name detection. Support differs by model, so check the [reasoning table](https://sidehop.com/docs/models/#reasoning).
- Use `max_tokens` to cap output, including reasoning tokens. Increase it if reasoning consumes the budget before an answer appears.
- `showThinking: false` excludes reasoning text from the answer used by assertions.

`GET https://api.sidehop.com/v1/models` returns the current model IDs, context lengths, and prices.

## Red teaming

Models with safety training often refuse to write adversarial inputs. To generate them with an uncensored model instead, set it as the [red team provider](/docs/red-team/configuration/):

```yaml
redteam:
  provider:
    id: openai:chat:deepseek-v4.1-flash-uncensored
    config:
      apiBaseUrl: https://api.sidehop.com/v1
      apiKeyEnvar: SIDEHOP_API_KEY
```

By default, promptfoo generates most attacks with its own remote service and does not call this provider. Turn that off so plugins that support local generation use the Sidehop model:

```bash
export PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true
```

Plugins and strategies that [require remote generation](/docs/red-team/configuration/#remote-generation) are not available in this mode.

These models are modified to reduce refusals. Review their output before using it outside a test.

## Example

The [provider-sidehop example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-sidehop) compares a stock model with its uncensored version on security questions.
