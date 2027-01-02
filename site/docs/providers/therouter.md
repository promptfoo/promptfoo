---
title: TheRouter
sidebar_label: TheRouter
description: 'Evaluate models through TheRouter with Promptfoo using Chat Completions. Select upstream providers, set ordered fallback models, and route requests through APAC.'
sidebar_position: 85
---

# TheRouter

Use `therouter:<model>` to call [TheRouter](https://therouter.ai/) through its
OpenAI-compatible Chat Completions endpoint. See the [OpenAI provider](/docs/providers/openai/)
for shared settings and review [upstream data policies](https://therouter.ai/docs/guides/privacy/logging/)
before sending sensitive data.

## Setup

1. Create an API key in [TheRouter](https://therouter.ai/).
2. Set `THEROUTER_API_KEY` in your environment, or pass `apiKey` / `apiKeyEnvar` in provider config:

```bash
export THEROUTER_API_KEY=your_api_key_here
```

Choose a model ID from the [TheRouter model catalog](https://therouter.ai/models/).

## Basic Configuration

```yaml
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
providers:
  - id: therouter:deepseek/deepseek-v4-flash
    config:
      temperature: 0.2
      max_tokens: 1000
```

## Endpoints and APAC Edge Routing

Requests go to `https://api.therouter.ai/v1` by default. Set `region: apac`
to use `https://hk-api.therouter.ai/v1`. An explicit `apiBaseUrl` takes priority
over the region, which takes priority over `THEROUTER_API_BASE_URL`.

For a different origin, explicitly select a credential with `apiKeyEnvar` or
`apiKey`. For an unauthenticated proxy, set `apiKeyRequired: false`. Reload
the provider to change its endpoint. OpenAI credentials and endpoint environment
variables do not apply by default.

```yaml
providers:
  - id: therouter:google/gemini-3.8-flash
    config:
      region: apac # Uses https://hk-api.therouter.ai/v1
```

## Automatic Model Fallbacks (`models`)

Use `models` for [ordered fallbacks](https://therouter.ai/docs/guides/routing/model-fallbacks/). TheRouter tries these models if the primary model is unavailable.

```yaml
providers:
  - id: therouter:openai/gpt-6.2-astra
    config:
      models:
        - anthropic/claude-sonnet-4.5
        - google/gemini-3.8-flash
```

The provider and prompt settings for `models` and `provider` accept templates
such as `{{ fallback_model }}`. Prompt settings take priority. Promptfoo checks
the primary and fallback models before sending sampling parameters. For example,
a DeepSeek R1 fallback removes `temperature`. A Claude Opus 4.7 fallback also
removes `top_p` and `top_k`. On GPT-6 Sol, `reasoning_effort: none` allows
sampling when the selected models support it.

With fallbacks enabled, Promptfoo estimates cost using the model TheRouter
returns and the reported input and output token counts. If the model is missing
or has no catalog price, set `cost` or both `inputCost` and `outputCost` to
supply your own per-token rates.

## Provider Selection Policies (`provider`)

Control upstream provider preference and failover rules per request with `provider`:

```yaml
providers:
  - id: therouter:deepseek/deepseek-v4-flash
    config:
      provider:
        order:
          - deepseek
        allow_fallbacks: true
        ignore:
          - google
```

Available fields match [TheRouter Provider Selection](https://therouter.ai/docs/guides/routing/provider-selection/):

| Option            | Type       | Description                                                                 |
| ----------------- | ---------- | --------------------------------------------------------------------------- |
| `order`           | `string[]` | Preferred upstream provider priority order                                  |
| `only`            | `string[]` | Restrict routing strictly to the specified provider brands                  |
| `ignore`          | `string[]` | Exclude specific provider brands from routing                               |
| `allow_fallbacks` | `boolean`  | Whether TheRouter may fall back to alternate providers if ordered ones fail |

## Environment Variables

| Variable                 | Description                                                 | Default                       |
| ------------------------ | ----------------------------------------------------------- | ----------------------------- |
| `THEROUTER_API_KEY`      | API key for authenticating requests to TheRouter            | -                             |
| `THEROUTER_API_BASE_URL` | Override base URL when `config.apiBaseUrl` / `region` unset | `https://api.therouter.ai/v1` |
