---
title: Hyperbolic
sidebar_position: 42
description: "Configure Hyperbolic's current chat inference API in Promptfoo, select a destination-specific credential, and review model availability, costs, and responses."
---

# Hyperbolic

Hyperbolic's current chat service uses `https://api.hyperbolic.ai/inference/v1`. The native Promptfoo `hyperbolic:*` adapters still default to the older `api.hyperbolic.xyz` origin; the chat adapter also overrides a configured `apiBaseUrl` with that old origin. **Do not give a current `sk_live_` key to those native adapters.** Use the explicitly configured OpenAI-compatible route below instead. See [Hyperbolic Inference](https://www.hyperbolic.ai/inference) for the current endpoint, account requirements, and model catalog.

## Setup

Create a key for Hyperbolic's current inference service and supply it through a dedicated local environment variable, `HYPERBOLIC_FLUX_API_KEY`. Do not reuse an OpenAI key or an old Hyperbolic key across destinations. Hyperbolic currently requires an eligible prepaid account; verify access before making a paid request.

## Provider Formats

### Text Generation (LLM)

Use `openai:chat:<model>` with the explicit Hyperbolic API base and named key selector shown below. This uses Promptfoo's OpenAI-compatible chat transport, not its native Hyperbolic adapter.

### Image Generation

The legacy `hyperbolic:image:<model>` adapter points at the old origin. No current first-party image route is established here; do not supply a current key to it.

### Audio Generation (TTS)

The legacy `hyperbolic:audio` adapter also defaults to the old origin. Its historical Melo endpoint does not establish current availability or compatibility.

## Available Models

Choose an ID from the [current inference catalog](https://www.hyperbolic.ai/inference) and confirm it is enabled for your account.

### Text Models (LLMs)

The example uses `glm-5.3-flash`. The current catalog, rather than old adapter identifiers, determines availability.

#### DeepSeek Models

Confirm a current ID and route in the catalog before configuring one.

#### Qwen Models

Confirm a current ID and route in the catalog before configuring one.

#### Meta Llama Models

Confirm a current ID and route in the catalog before configuring one.

#### Other Models

Use the same catalog check for other publishers.

### Vision-Language Models (VLMs)

A text chat endpoint does not by itself establish image-input support. Verify the selected model and request format separately.

### Image Generation Models

Current image support through the native adapter is unverified.

### Audio Generation Models

Current audio support through the native adapter is unverified.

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

#### Image Generation Options

Historical image options are not a current first-party contract.

#### Audio Generation Options

Historical Melo options are not a current first-party contract.

## Example Usage

### Text Generation Example

After verifying the destination and setting the dedicated key, run the config above:

```sh
promptfoo eval --no-share
```

The request may be billed. `--no-share` prevents automatic Cloud sharing; it does not disable local evaluation results, caches, exports, or Hyperbolic's own data handling.

### Image Generation Example

No runnable native image example is provided while the adapter targets the old origin.

### Audio Generation Example

No runnable native audio example is provided while the adapter targets the old origin.

### Vision-Language Model Example

Check the current vendor model documentation and input schema before sending an image; the text example does not validate a vision route.

## Cost Information

Consult the current vendor prices. A missing Promptfoo cost field is unmeasured, not a zero charge.

### Text Models

If you configure `inputCost` and `outputCost`, use verified USD-per-token rates for the actual model. The values are estimates and do not cap billing.

### Image Models

Historical native image estimates should not be used to price an unverified current route.

### Audio Models

Historical native audio estimates should not be used to price an unverified current route.

## Getting Started

Start with the single chat request above and inspect the response before expanding the matrix.

## Notes

The Hyperbolic service receives the prompt and may route it according to its current service terms. Validate model identity, usage, and retention against the current account and API documentation.
