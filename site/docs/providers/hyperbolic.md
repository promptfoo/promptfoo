---
title: Hyperbolic
sidebar_position: 42
description: Evaluate text and vision models with Hyperbolic's OpenAI-compatible inference API.
---

# Hyperbolic

## Setup

Generate an `sk_live_` API key in [Hyperbolic](https://app.hyperbolic.ai) and set `HYPERBOLIC_API_KEY`. Personal accounts require at least $5 in credits. Organizations require a positive balance.

<a id="provider-formats"></a>
<a id="text-generation-llm"></a>
<a id="text-models-llms"></a>
<a id="deepseek-models"></a>
<a id="qwen-models"></a>
<a id="meta-llama-models"></a>
<a id="other-models"></a>

## Available Models

Use `hyperbolic:<model-id>` with an exact ID from the [inference catalog](https://www.hyperbolic.ai/docs/inference/overview#available-models). Promptfoo sends chat requests to `https://api.hyperbolic.ai/inference/v1/chat/completions`.

<a id="example-usage"></a>
<a id="text-generation-example"></a>

## Configuration

If you override the endpoint with `config.apiBaseUrl` or `config.apiHost`, select a credential for that endpoint with `config.apiKeyEnvar` or `config.apiKey`. Custom endpoints do not inherit the hosted API key.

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

<a id="configuration-options"></a>
<a id="text-generation-options"></a>

The provider accepts [OpenAI chat options](./openai.md) and forwards backend-specific fields from `config.passthrough`. Allow space in `max_tokens` for thinking and the final answer.

<a id="vision-language-model-example"></a>

### Vision-Language Models (VLMs)

Vision models differ in the [image inputs they accept](https://www.hyperbolic.ai/docs/inference/text-apis#image-input). For example, `kimi-k3` supports HTTPS image URLs, while `glm-5.3-flash` requires base64 data URLs.

<a id="text-models"></a>

## Cost Information

For listed models on the hosted endpoint, Promptfoo estimates spend using the input, cached input and output token counts. Reasoning tokens are included in the output count. Set `config.inputCost` and `config.outputCost` in USD per token to override the rates, or `config.cost` to set both. An input override also applies to cache hits. Unknown models and custom chat endpoints require explicit rates.

<a id="notes"></a>

## Migrating older configurations

[Hyperbolic decommissioned its previous API](https://www.hyperbolic.ai/docs/inference/overview#moving-from-the-previous-inference-api). Remove any override pointing to `https://api.hyperbolic.xyz/v1`, replace your old key, and choose a current model. Promptfoo preserves explicit model IDs to avoid changing evaluation targets silently.

<a id="image-generation"></a>
<a id="audio-generation-tts"></a>
<a id="image-generation-models"></a>
<a id="audio-generation-models"></a>
<a id="image-generation-options"></a>
<a id="audio-generation-options"></a>
<a id="image-generation-example"></a>
<a id="audio-generation-example"></a>
<a id="image-models"></a>
<a id="audio-models"></a>

### Image generation and text-to-speech

Hyperbolic no longer hosts image generation, text-to-speech or base completion models. The `hyperbolic:image:<model>` and `hyperbolic:audio:<model>` selectors require a custom `config.apiBaseUrl` implementing the old media API. To track spend, set `config.cost` in USD per image or per character of audio input. Promptfoo leaves the cost unknown without a configured rate. Choose an endpoint you trust and supply its credentials via `config.apiKeyEnvar`.

## Getting Started

```bash
npx promptfoo@latest init --example provider-hyperbolic
cd provider-hyperbolic
npx promptfoo@latest eval
```
