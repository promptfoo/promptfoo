---
title: Hyperbolic
sidebar_position: 42
description: "Configure Hyperbolic's current chat inference API in Promptfoo, select a destination-specific credential, and review model availability, costs, and responses."
---

# Hyperbolic

Hyperbolic's current chat service uses `https://api.hyperbolic.ai/inference/v1`. The native Promptfoo `hyperbolic:*` adapters still default to the older `api.hyperbolic.xyz` origin; the chat adapter also overrides a configured `apiBaseUrl` with that old origin. **Do not give a current `sk_live_` key to those native adapters.** Use the explicitly configured OpenAI-compatible route below instead. See [Hyperbolic Inference](https://www.hyperbolic.ai/inference) for the current endpoint, account requirements, and model catalog.

## Setup

Create a key for Hyperbolic's current inference service and supply it through a dedicated local environment variable, `HYPERBOLIC_FLUX_API_KEY`. Do not reuse an OpenAI key or an old Hyperbolic key across destinations. Hyperbolic currently requires an eligible prepaid account; verify access before making a paid request.

For legacy audio and image adapters, set `config.apiKeyEnvar` to select a different variable.
An explicit `config.apiKey` takes precedence. If the named variable is absent, promptfoo
falls back to `HYPERBOLIC_API_KEY`. An empty credential stops the request.

## Provider Formats

### Text Generation (LLM)

Use `openai:chat:<model>` with the explicit Hyperbolic API base and named key selector shown below. This uses Promptfoo's OpenAI-compatible chat transport, not its native Hyperbolic adapter.

### Image Generation

<a id="image-generation-models"></a>

<a id="image-generation-options"></a>

<a id="image-generation-example"></a>

<a id="image-models"></a>

The legacy `hyperbolic:image:<model>` adapter points at the old origin. Do not supply an inference key to it.

### Audio Generation (TTS)

<a id="audio-generation-models"></a>

<a id="audio-generation-options"></a>

<a id="audio-generation-example"></a>

<a id="audio-models"></a>

The legacy `hyperbolic:audio` adapter also defaults to the old origin. Do not supply an inference key to it.

## Available Models

Choose an ID from the [current inference catalog](https://www.hyperbolic.ai/inference) and confirm it is enabled for your account.

### Text Models (LLMs)

<a id="deepseek-models"></a>

<a id="qwen-models"></a>

<a id="meta-llama-models"></a>

<a id="other-models"></a>

The example uses `glm-5.3-flash`. The current catalog, rather than old adapter identifiers, determines availability.

### Vision-Language Models (VLMs)

A text chat endpoint does not by itself establish image-input support. Verify the selected model and request format separately.

## Configuration

```yaml title="promptfooconfig.yaml"
prompts:
  - 'Name one primary color.'
providers:
  - id: openai:chat:glm-5.3-flash
    config:
      apiBaseUrl: https://api.hyperbolic.ai/inference/v1
      apiKeyEnvar: HYPERBOLIC_FLUX_API_KEY
      headers:
        OpenAI-Organization: ''
      max_tokens: 64
tests:
  - assert:
      - type: javascript
        value: typeof output === 'string' && output.trim().length > 0
```

This sends one prompt and the dedicated bearer key to Hyperbolic. The empty organization header deliberately overrides any ambient `OPENAI_ORGANIZATION` value in the compatible adapter. The local check measures only nonblank output. The transport may follow redirects; use an operator-controlled egress policy if redirect rejection is required.

### Configuration Options

#### Text Generation Options

Use only chat parameters supported by both the selected Hyperbolic model and Promptfoo's [OpenAI-compatible chat adapter](/docs/providers/openai/). A seed is not a guarantee of identical output.

## Example Usage

### Text Generation Example

After verifying the destination and setting the dedicated key, run the config above:

```sh
promptfoo eval --no-share
```

The request may be billed. `--no-share` prevents automatic Cloud sharing; it does not disable local evaluation results, caches, exports, or Hyperbolic's own data handling.

### Vision-Language Model Example

Check the current vendor model documentation and input schema before sending an image; the text example does not validate a vision route.

## Cost Information

Check [Hyperbolic's inference catalog](https://www.hyperbolic.ai/inference) for current rates.

### Text Models

Set `inputCost` and `outputCost` in USD per token to override the text estimate. These settings take precedence over `cost`.

## Getting Started

Start with the single chat request above and inspect the response before expanding the matrix.

## Notes

The Hyperbolic service receives the prompt and may route it according to its current service terms. Validate model identity, usage, and retention against the current account and API documentation.
