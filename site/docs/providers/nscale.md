---
title: Nscale
description: Use Nscale Serverless Inference API with promptfoo for cost-effective AI model evaluation and testing
---

# Nscale

Use [Nscale's Serverless Inference API](https://docs.nscale.com/) for chat. Promptfoo also supports completion, embedding and image selectors if your deployment serves those endpoints.

## Setup

Set your Nscale service token as an environment variable:

```bash
export NSCALE_SERVICE_TOKEN=your_service_token_here
```

Alternatively, you can add it to your `.env` file:

```env
NSCALE_SERVICE_TOKEN=your_service_token_here
```

You can also supply `config.apiKey` or select a credential variable with `config.apiKeyEnvar`. Nscale does not fall back to `OPENAI_API_KEY` by default; set `apiKeyEnvar: OPENAI_API_KEY` to use that variable explicitly. The same credential rules apply when you set a custom `apiBaseUrl`.

### Obtaining Credentials

You can obtain service tokens by:

1. Signing up at [Nscale](https://nscale.com/)
2. Navigating to your account settings
3. Going to "Service Tokens" section

## Configuration

To use Nscale models in your promptfoo configuration, use the `nscale:` prefix followed by the model name:

```yaml
providers:
  - nscale:Qwen/Qwen3.8-27B
```

Model IDs are the upstream Hugging Face repository IDs and are case-sensitive.

## Model Types

Nscale supports different types of models through specific endpoint formats:

### Chat Completion Models (Default)

For chat completion models, you can use either format:

```yaml
providers:
  - nscale:chat:<model-id>
  - nscale:<model-id> # Defaults to chat
```

### Completion Models

For text completion models:

```yaml
providers:
  - nscale:completion:<model-id>
```

### Embedding Models

For embedding models:

```yaml
providers:
  - nscale:embedding:Qwen3-Embedding-8B
  - nscale:embeddings:Qwen3-Embedding-8B # Alternative format
```

### Text-to-Image Models

For image generation models:

```yaml
providers:
  - nscale:image:black-forest-labs/FLUX.1-schnell
```

## Popular Models

The authoritative list for your account is `GET https://inference.api.nscale.com/v1/models`,
which also returns pricing and context length:

```bash
curl -fsS https://inference.api.nscale.com/v1/models \
  -H "Authorization: Bearer $NSCALE_SERVICE_TOKEN"
```

### Text Generation Models

Use a returned `id` after the `nscale:` or `nscale:chat:` prefix.

Nscale's [serverless catalog](https://docs.nscale.com/docs/ai-services/models) lists GLM 5.3 and Qwen 3.8 27B. The [chat guide](https://docs.nscale.com/docs/use-cases/chat) uses `Qwen/Qwen3.8-27B`. The public catalog currently lists only chat models. Check your account's model list before using the deployment-specific examples below.

### Embedding Models

Nscale's embedding API reference shows `Qwen3-Embedding-8B`. Confirm it in
your organization's `/v1/models` response before running an eval.

### Text-to-Image Models

Nscale's image API reference shows
`nscale:image:black-forest-labs/FLUX.1-schnell`. Confirm it in your organization's catalog before
running an eval.

| Model               | Provider Format                                         | Use Case                      |
| ------------------- | ------------------------------------------------------- | ----------------------------- |
| Flux.1 Schnell      | `nscale:image:black-forest-labs/FLUX.1-schnell`         | Fast image generation         |
| Stable Diffusion XL | `nscale:image:stabilityai/stable-diffusion-xl-base-1.0` | High-quality image generation |
| SDXL Lightning      | `nscale:image:ByteDance/SDXL-Lightning`                 | Ultra-fast image generation   |

## Configuration Options

Nscale supports standard OpenAI-compatible parameters:

```yaml
providers:
  - id: nscale:Qwen/Qwen3.8-27B
    config:
      temperature: 0.7
      max_tokens: 1024
      top_p: 0.9
      frequency_penalty: 0.1
      presence_penalty: 0.2
      stop: ['END', 'STOP']
      seed: 42
```

### Supported Parameters

- `temperature`: Controls randomness (0.0 to 2.0). Defaults to `0` unless set.
- `max_tokens`: Maximum number of tokens to generate. Defaults to `1024` unless set.
- `top_p`: Nucleus sampling parameter
- `frequency_penalty`: Reduces repetition based on frequency
- `presence_penalty`: Reduces repetition based on presence
- `stop`: Stop sequences to halt generation
- `seed`: Deterministic sampling seed

Any other parameter is forwarded to the Nscale API unchanged.

:::note

Streaming is not supported. Promptfoo reads each response as a single JSON body, so
setting `stream: true` produces a response it cannot parse.

:::

## Example Configuration

Here's a complete example configuration:

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
providers:
  - id: nscale:Qwen/Qwen3.8-27B
    config:
      max_tokens: 8192

prompts:
  - 'Explain {{concept}} in simple terms'
  - 'What are the key benefits of {{concept}}?'

tests:
  - vars:
      concept: quantum computing
    assert:
      - type: contains
        value: 'quantum'
```

## Pricing

Nscale prices text generation and embeddings per token, and images per megapixel. Check
[Nscale's model endpoint API](https://docs.nscale.com/api-reference/models/list-endpoints) for current rates available to your organization.

Promptfoo has no Nscale-specific token price table. For chat, completion, or embedding estimates, set `cost` or `inputCost`/`outputCost` in USD per token. Image estimates use legacy fixed model rates multiplied by the number of images; they do not adjust for resolution or use those token-cost settings.

## Key Features

Nscale hosts the models and exposes an OpenAI-compatible API. See [Nscale's documentation](https://docs.nscale.com/) for throughput, rate limits, and available regions.

## Error Handling

The Nscale provider includes built-in error handling for common issues:

- Network timeouts and retries
- Rate limiting
- Invalid API key errors
- Model availability issues

## Support

For support with the Nscale provider:

- [Nscale Documentation](https://docs.nscale.com/)
- [Nscale Community Discord](https://discord.gg/nscale)
- [promptfoo GitHub Issues](https://github.com/promptfoo/promptfoo/issues)
