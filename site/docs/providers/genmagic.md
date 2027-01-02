---
sidebar_label: GenMagic
description: 'Evaluate 450+ chat, free-tier, and image generation models through GenMagic pay-as-you-go API with reconciled X-Cost-Cents cost reporting'
---

# GenMagic

[GenMagic](https://genmagic.co/) provides a unified pay-as-you-go OpenAI-compatible API across 450+ models from OpenAI, Anthropic, Google, DeepSeek, Meta, Qwen, Black Forest Labs, and others using one API key.

## Setup

1. Create an API key at [genmagic.co/get-api-key](https://genmagic.co/get-api-key) (includes free starter credit and `:free` daily models with no card required).
2. Set the `GENMAGIC_API_KEY` environment variable:

```bash
export GENMAGIC_API_KEY=gm_your_api_key
```

## Chat models

Use `genmagic:<model>` or `genmagic:chat:<model>`. Colon-suffixed model IDs such as `:free` and `:tee` are preserved intact.

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - 'Summarize in two sentences: {{topic}}'

providers:
  - id: genmagic:google/gemma-4-31b-it:free
  - id: genmagic:anthropic/claude-sonnet-5.5
    config:
      temperature: 0.2
      max_tokens: 512

tests:
  - vars:
      topic: 'How pay-as-you-go AI gateways work'
```

## Image generation models

Use `genmagic:image:<model>` to evaluate image models through GenMagic's `/api/v1/images/generations` endpoint:

```yaml title="promptfooconfig.yaml"
providers:
  - id: genmagic:image:google/gemini-nano-banana-3
  - id: genmagic:image:black-forest-labs/flux-3-1-image
```

## Reconciled cost reporting

GenMagic [reports image generation charges](https://genmagic.co/developers) in the `X-Cost-Cents` response header. Promptfoo converts the charge to USD and keeps the original value in `metadata.genmagic.costCents`. Explicit `cost`, `inputCost`, and `outputCost` settings take precedence.

Chat completions report token counts in `usage`. Set `inputCost` and `outputCost` to the model’s per-token prices in USD when Promptfoo has no pricing for your model. If a custom chat gateway supplies `X-Cost-Cents`, Promptfoo also recognizes it.

## Custom base URL or key variable

To route through a proxy or custom environment variable, set `apiBaseUrl` and `apiKeyEnvar`:

```yaml
providers:
  - id: genmagic:anthropic/claude-sonnet-5.5
    config:
      apiBaseUrl: https://proxy.example.com/v1
      apiKeyEnvar: MY_GENMAGIC_KEY
```

For the full catalog of live model IDs and prices, visit [genmagic.co/developers](https://genmagic.co/developers) or query `GET https://genmagic.co/api/v1/models`.
