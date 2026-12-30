---
sidebar_label: Cloudflare Workers AI
description: Configure Cloudflare Workers AI chat and embedding models for evals with account-scoped authentication, exact model IDs, and OpenAI-compatible requests.
---

# Cloudflare Workers AI

This provider connects to Cloudflare Workers AI [text-generation and embedding models](https://developers.cloudflare.com/workers-ai/models/) through its OpenAI-compatible API.

Cloudflare receives the prompt or embedding input and account-scoped credential. Review model availability, billing, and retention before running an evaluation. Use `--no-share` to prevent automatic Cloud sharing; cache, local results, exports, and Cloudflare storage are independent.

## Required Configuration

Set your Cloudflare account ID and API key as environment variables:

```sh
export CLOUDFLARE_ACCOUNT_ID=your_account_id_here
export CLOUDFLARE_API_KEY=your_api_key_here
```

The Cloudflare account ID is not secret and can be included in your promptfoo configuration file. The API key is secret, so use environment variables instead of hardcoding it in config files.

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - Tell me a funny joke about {{topic}}

providers:
  - id: cloudflare-ai:chat:@cf/openai/gpt-oss-120b

tests:
  - vars:
      topic: programming
    assert:
      - type: icontains
        value: '{{topic}}'
```

### Alternative Environment Variable Names

You can select custom environment variable names with `apiKeyEnvar` and `accountIdEnvar`, but the current Workers wrapper falls back to ambient `CLOUDFLARE_API_KEY` and `CLOUDFLARE_ACCOUNT_ID` if either selected variable is missing. These selectors are not a fail-closed destination boundary. An explicit `accountId` also takes precedence over `accountIdEnvar`.

```yaml
providers:
  - id: cloudflare-ai:chat:@cf/qwen/qwen2.5-coder-32b-instruct
    config:
      apiKeyEnvar: CUSTOM_CLOUDFLARE_KEY
      accountIdEnvar: CUSTOM_CLOUDFLARE_ACCOUNT
```

## OpenAI Compatibility

Cloudflare documents these [OpenAI-compatible endpoints](https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/):

- **Chat completions**: `https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1/chat/completions`
- **Embeddings**: `https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1/embeddings`

Supported parameters and capabilities vary by model. Check the model's Cloudflare documentation before configuring sampling options, tools, or multimodal inputs.

For [Clairic](https://developers.cloudflare.com/workers-ai/models/clairic/) and
[Clairic Flash](https://developers.cloudflare.com/workers-ai/models/clairic-flash/), use the
[HTTP provider](./http.md) with the Workers AI `/ai/run` endpoint. These models accept a
`state` and typed `fields`. The [ticket routing example](https://github.com/promptfoo/promptfoo/tree/main/examples/compare-decision-models)
compares their enum predictions with SubQ Snap and ScaleDown Toolcall.

For [Clef 2](https://developers.cloudflare.com/workers-ai/models/clef-2/), use the HTTP provider. POST to `/accounts/{account_id}/ai/run/@cf/cloudflare/clef-2` with `model: clef-2`, `state` and [typed questions](https://developers.cloudflare.com/workers-ai/concepts/decision-models/). Read the predictions from `result.answers`.

## Provider Types

Use the `chat` or `embedding` provider type for the documented endpoints. The legacy `completion` type is described below.

### Chat Completion

For conversational AI and instruction-following models:

```yaml
providers:
  - cloudflare-ai:chat:@cf/openai/gpt-oss-120b
  - cloudflare-ai:chat:@cf/meta/llama-4-scout-17b-16e-instruct
  - cloudflare-ai:chat:@cf/mistralai/mistral-small-3.1-24b-instruct
```

### Text Completion

The legacy `cloudflare-ai:completion:<model>` selector sends requests to `/ai/v1/completions`. Cloudflare's current compatibility documentation does not establish support for this endpoint. Use a `cloudflare-ai:chat:<model>` selector for new text-generation configurations, including code generation.

Phi-2 was deprecated on May 30, 2026 and should no longer be used for onboarding; see the [Workers AI model catalog](https://developers.cloudflare.com/workers-ai/models/) for currently supported models.

### Embeddings

Cloudflare [retired EmbeddingGemma 300M](https://developers.cloudflare.com/changelog/post/2026-11-05-planned-model-deprecations/). When switching to [EmbeddingGemma 2](https://developers.cloudflare.com/workers-ai/models/embeddinggemma-2/), rebuild existing vectors and recalibrate similarity thresholds on representative inputs.

```yaml
providers:
  - cloudflare-ai:embedding:@cf/google/embeddinggemma-2
  - cloudflare-ai:embedding:@cf/baai/bge-large-en-v1.5
```

## Current Model Examples

### Model Catalog {#state-of-the-art-models-2025}

Check Cloudflare's [model catalog](https://developers.cloudflare.com/workers-ai/models/) for exact
model IDs and supported endpoints. Features documented for the Responses API are not automatically
available through `cloudflare-ai:chat:`.

## Configuration Examples

### Basic Chat Configuration

```yaml
providers:
  - id: cloudflare-ai:chat:@cf/deepseek-ai/deepseek-v4.1-flash-1214
    config:
      accountId: your_account_id_here
      max_tokens: 8192
```

### Advanced Configuration with Multiple Models

```yaml
providers:
  - id: cloudflare-ai:chat:@cf/meta/llama-4-scout-17b-16e-instruct
    config:
      accountId: your_account_id_here
      temperature: 0.8
      max_tokens: 500
      top_p: 0.9
      frequency_penalty: 0.1
      presence_penalty: 0.1

  - id: cloudflare-ai:chat:@cf/qwen/qwen2.5-coder-32b-instruct
    config:
      accountId: your_account_id_here
      temperature: 0.2
      max_tokens: 2000
```

### Embedding Configuration

```yaml
providers:
  - id: cloudflare-ai:embedding:@cf/google/embeddinggemma-2
    config:
      accountId: your_account_id_here
```

## Custom API Base URL

The default URL is derived from the account ID under `https://api.cloudflare.com`. A configured `apiBaseUrl` overrides it and can receive the resolved Cloudflare bearer credential and full request. Do not point it at an unrelated origin while a real ambient token is available. The current wrapper does not restrict that destination or reject unexpected redirects.

Custom headers can also survive direct provider serialization. Avoid credential headers in persisted configuration; if sensitive configuration is unavoidable, use `--no-write --no-share --no-cache`, do not export results, and review Cloudflare's own retention separately.

## See Also

- [Cloudflare Workers AI Models](https://developers.cloudflare.com/workers-ai/models/) - Complete model catalog
- [Cloudflare Workers AI OpenAI Compatibility](https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/) - OpenAI-compatible endpoints
- [OpenAI Provider](./openai.md) - For comparison with OpenAI models
- [Getting Started with Promptfoo](../getting-started.md) - Basic setup guide
