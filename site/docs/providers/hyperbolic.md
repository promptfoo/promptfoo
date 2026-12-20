---
title: Hyperbolic
sidebar_position: 42
description: Evaluate text and vision models with Hyperbolic's OpenAI-compatible inference API.
---

# Hyperbolic

## Setup

Generate an `sk_live_` API key in [Hyperbolic](https://app.hyperbolic.ai) and set `HYPERBOLIC_API_KEY`. Personal accounts require at least $5 in credits. Organizations require a positive balance.

Use `hyperbolic:<model-id>` with an exact ID from the [inference catalog](https://www.hyperbolic.ai/docs/inference/overview#available-models). Promptfoo sends chat requests to `https://api.hyperbolic.ai/inference/v1/chat/completions`.

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
providers:
  - id: hyperbolic:glm-5.3-flash
    config:
      max_tokens: 8192

prompts:
  - 'What is {{a}} multiplied by {{b}}?'

tests:
  - vars:
      a: 7
      b: 8
    assert:
      - type: contains
        value: '56'
```

The provider accepts [OpenAI chat options](./openai.md) and forwards backend-specific fields from `config.passthrough`. Allow space in `max_tokens` for thinking and the final answer. Vision models differ in the [image inputs they accept](https://www.hyperbolic.ai/docs/inference/text-apis#image-input). For example, `kimi-k3` supports HTTPS image URLs, while `glm-5.3-flash` requires base64 data URLs.

## Cost estimates

For listed models on the hosted endpoint, Promptfoo estimates spend using the input, cached input and output token counts. Reasoning tokens are included in the output count. Set `config.inputCost` and `config.outputCost` in USD per token to override the rates, or `config.cost` to set both. An input override also applies to cache hits. Unknown models and custom chat endpoints require explicit rates.

## Migrating older configurations

[Hyperbolic decommissioned its previous API](https://www.hyperbolic.ai/docs/inference/overview#moving-from-the-previous-inference-api). Remove any override pointing to `https://api.hyperbolic.xyz/v1`, replace your old key, and choose a current model. Promptfoo preserves explicit model IDs to avoid changing evaluation targets silently.

Hyperbolic no longer hosts image generation, text-to-speech or base completion models. The `hyperbolic:image:<model>` and `hyperbolic:audio:<model>` selectors require a custom `config.apiBaseUrl` implementing the old media API. Their cost estimates use legacy assumptions. Choose an endpoint you trust and supply its credentials via `config.apiKeyEnvar`.

## Examples

```bash
npx promptfoo@latest init --example provider-hyperbolic
cd provider-hyperbolic
npx promptfoo@latest eval
```
