---
title: OrcaRouter
sidebar_label: OrcaRouter
sidebar_position: 59
description: 'Use OrcaRouter with promptfoo to evaluate OpenAI-compatible routed models, configure adaptive or fallback routing, and compare upstream providers in one eval.'
---

# OrcaRouter

[OrcaRouter](https://www.orcarouter.ai/) is an OpenAI-compatible meta-router that provides a single endpoint for OpenAI, Anthropic, Google, DeepSeek, Grok, Qwen, MiniMax, Kimi, and other upstreams. It also offers an adaptive `orcarouter/auto` virtual router whose strategy (`cheapest`, `balanced`, `quality`, `adaptive`, `gated_adaptive`) is configured per workspace from the [routing console](https://www.orcarouter.ai/console/routing).

OrcaRouter follows the OpenAI API format — see the [OpenAI provider documentation](/docs/providers/openai/) for shared request semantics.

## Setup

1. Get your API key from [OrcaRouter](https://www.orcarouter.ai/).
2. Set the `ORCAROUTER_API_KEY` environment variable, or specify `apiKey` in your config.

## Popular models

Check the current [OrcaRouter catalog](https://www.orcarouter.ai/models) for exact model IDs, endpoint support, and the upstream recipient. A provider ID accepted by Promptfoo does not establish that a route is deployed or that its underlying model has not changed.

## Basic Configuration

```yaml title="promptfooconfig.yaml"
providers:
  - id: orcarouter:orcarouter/auto
    config:
      max_tokens: 256
prompts:
  - 'Reply with exactly: ready'
tests:
  - assert:
      - type: equals
        value: ready
```

An uncached run normally makes one request to OrcaRouter and no hosted grading request. OrcaRouter selects the upstream, which receives the prompt; routing or fallback can add upstream attempts. Use `--no-share` to prevent automatic Cloud sharing, and review gateway/upstream retention separately.

If you route OrcaRouter traffic through a proxy or compatible gateway, set `apiBaseUrl` in the provider config. Precedence is `config.apiBaseUrl` → the hardcoded OrcaRouter default (`https://api.orcarouter.ai/v1`). The generic OpenAI base URL env vars are not consulted for this provider.

The same pattern applies to `apiKeyEnvar` — set it to read your API key from a custom environment variable name (default `ORCAROUTER_API_KEY`).

```yaml
providers:
  - id: orcarouter:REGISTERED_ROUTE
    config:
      apiBaseUrl: https://orcarouter-gateway.example.invalid/v1
      apiKeyEnvar: MY_PROXY_KEY
```

The proxy placeholder is intentionally nonresolving. Replace it only with a verified destination and use a key issued for that destination. A missing named selector does not fall back to `ORCAROUTER_API_KEY`; redirects require separate network controls.

## Adaptive routing with `orcarouter/auto`

`orcarouter/auto` is a virtual router (not a model) — invoke it as `orcarouter:orcarouter/auto`. OrcaRouter seeds each workspace with an `auto` router whose strategy and candidate model pool are configured in the [routing console](https://www.orcarouter.ai/console/routing). The same `/chat/completions` endpoint is used; OrcaRouter selects the upstream per request.

You can also pass a `models` fallback list and a `route` mode for hard-failover behavior:

```yaml
providers:
  - id: orcarouter:REGISTERED_PRIMARY_ROUTE
    config:
      route: fallback
      models:
        - REGISTERED_PRIMARY_ROUTE
        - REGISTERED_FALLBACK_ROUTE
```

When `route: fallback` and the primary upstream errors out, OrcaRouter walks the `models` list in order.

:::note
OrcaRouter's own docs show fallback configuration as `extra_body: { models, route }` because they're written for the OpenAI Python SDK, which merges `extra_body` into the wire request. In promptfoo's YAML, write `models` and `route` directly at the provider `config` level — the provider promotes them to top-level body fields for you.
:::

## Thinking / Reasoning Models

Reasoning-capable models (Anthropic Claude Opus, OpenAI GPT-5 family, DeepSeek Reasoner, Gemini reasoning previews, etc.) may return a `reasoning` field alongside `content`. By default, promptfoo prefixes the reasoning content as `Thinking: ...\n\n<actual response>`. Exclude it from the surfaced output with `showThinking: false`; this does not prevent upstream generation, transmission, or retention in raw responses and caches:

```yaml
providers:
  - id: orcarouter:anthropic/claude-opus-5
    config:
      showThinking: false # Hide thinking content from output (default: true)
```

Promptfoo omits `temperature` for Claude Opus 4 and later, OpenAI GPT-5 and o-series, and DeepSeek Reasoner/R1 models. For other models that do not support sampling parameters, set `omitDefaults: true` and leave sampling parameters unset in your config and environment.

## Features

- Access to OpenAI, Anthropic, Google, DeepSeek, Grok, Qwen, Kimi, MiniMax, and other upstream providers through one endpoint.
- Adaptive workload-aware routing via `orcarouter/auto` with strategies tunable from the console (no client redeploy required).
- Explicit fallback chains using `models` + `route: fallback`.
- OpenAI-compatible request/response format — works with all standard promptfoo features (assertions, multi-prompt, multimodal where the underlying model supports it).
