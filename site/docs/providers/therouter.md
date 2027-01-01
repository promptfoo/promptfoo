---
title: TheRouter
sidebar_label: TheRouter
description: 'Use TheRouter with promptfoo to evaluate models behind one OpenAI-compatible gateway, configure ordered fallback chains, select upstream providers, and switch between global and APAC edge endpoints.'
---

# TheRouter

[TheRouter](https://therouter.ai/) is an OpenAI-compatible LLM routing and governance gateway providing unified access to models from OpenAI, Anthropic, Google, DeepSeek, Qwen, and other upstream providers with automatic failover and per-request provider selection.

TheRouter follows the OpenAI Chat Completions format — see the [OpenAI provider documentation](/docs/providers/openai/) for shared request options.

## Setup

1. Create an API key in the [TheRouter console](https://therouter.ai/).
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

  - id: therouter:anthropic/claude-sonnet-4.5
    config:
      max_tokens: 2000

  - id: therouter:openai/gpt-6.2-astra
    config:
      max_tokens: 1000
```

## Endpoints and APAC Edge Routing

By default, requests target TheRouter's global endpoint (`https://api.therouter.ai/v1`). To route through TheRouter's APAC Hong Kong edge gateway (`https://hk-api.therouter.ai/v1`) or a custom gateway URL, use `region: apac`, `THEROUTER_API_BASE_URL`, or `apiBaseUrl`:

- Resolution order: `config.apiBaseUrl` → `config.region: apac` (`https://hk-api.therouter.ai/v1`) → `THEROUTER_API_BASE_URL` → `https://api.therouter.ai/v1`
- Generic `OPENAI_API_KEY`, `OPENAI_API_HOST`, `OPENAI_API_BASE_URL`, and `OPENAI_BASE_URL` environment variables are ignored so OpenAI settings never misroute TheRouter traffic.

```yaml
providers:
  - id: therouter:google/gemini-3.8-flash
    config:
      region: apac # Uses https://hk-api.therouter.ai/v1
```

## Automatic Model Fallbacks (`models`)

Configure an ordered fallback chain with `models`. When the primary `model` fails due to downtime, 429 rate limits, or 5xx errors, TheRouter walks the fallback candidates in priority order:

```yaml
providers:
  - id: therouter:openai/gpt-6.2-astra
    config:
      models:
        - anthropic/claude-sonnet-4.5
        - google/gemini-3.8-flash
```

Both provider-level and prompt-level `config.models` support Nunjucks variable substitution (for example `{{ fallback_model }}`). Promptfoo also inspects both the effective model and fallback candidates so unsupported sampling parameters (such as `temperature` on DeepSeek Reasoner/R1 and Claude models with deprecated sampling controls such as Opus 4.7+) are omitted automatically, while models that accept sampling (such as `anthropic/claude-opus-4.6`) retain `temperature` when configured.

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
