---
sidebar_label: Cloudflare AI Gateway
sidebar_position: 47
description: Route AI requests through Cloudflare AI Gateway for caching, rate limiting, and analytics.
---

# Cloudflare AI Gateway

[Cloudflare AI Gateway](https://developers.cloudflare.com/ai-gateway/) receives the prompts, credentials, and responses routed through it, then forwards authorized requests to the selected upstream provider. Its caching, logging, rate limits, and fallback behavior depend on gateway configuration; none is a Promptfoo guarantee.

## Provider Format

```
cloudflare-gateway:{provider}:{model}
```

**Examples:**

- `cloudflare-gateway:openai:gpt-5.2`
- `cloudflare-gateway:anthropic:claude-sonnet-5`
- `cloudflare-gateway:groq:openai/gpt-oss-120b`

## Required Configuration

Set your Cloudflare account ID and gateway ID:

```sh
export CLOUDFLARE_ACCOUNT_ID=your_account_id_here
export CLOUDFLARE_GATEWAY_ID=your_gateway_id_here
```

### Provider API Keys

You need API keys for the providers you're routing through:

```sh
# For OpenAI
export OPENAI_API_KEY=your_openai_key

# For Anthropic
export ANTHROPIC_API_KEY=your_anthropic_key

# For Groq
export GROQ_API_KEY=your_groq_key
```

### Using BYOK (Bring Your Own Keys)

Cloudflare supports gateway-stored [BYOK credentials](https://developers.cloudflare.com/ai-gateway/configuration/bring-your-own-keys/), but the provider-specific Promptfoo wrappers still require their upstream provider's credential. Do not omit that credential or send an unrelated ambient key. Use Cloudflare's supported account API or gateway route when you need a true gateway-only BYOK flow.

### Authenticated Gateways

New gateways require authentication. Supply the dedicated gateway token through `CF_AIG_TOKEN` rather than interpolating it into configuration:

```sh
export CF_AIG_TOKEN=your_gateway_token_here
```

:::warning Credential retention
The current provider constructs a `cf-aig-authorization` header in memory. Direct provider serialization can include that header even when the token came from the shell; the Azure wrapper also constructs an `api-key` header. Do not serialize, export, or share an authenticated provider descriptor. For a sensitive test, use `--no-write --no-share --no-cache`, avoid `-o`, and keep debug logs disabled. These flags address distinct local/Cloud surfaces and do not control Cloudflare or upstream retention.
:::

## Basic Usage

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - 'Answer this question: {{question}}'

providers:
  - id: cloudflare-gateway:openai:gpt-5.2
    config:
      accountId: '{{env.CLOUDFLARE_ACCOUNT_ID}}'
      gatewayId: '{{env.CLOUDFLARE_GATEWAY_ID}}'
      temperature: 0.7

tests:
  - vars:
      question: What is the capital of France?
```

```sh
promptfoo eval --no-write --no-share --no-cache
```

## Supported Providers

The `cloudflare-gateway` adapter supports these provider-specific chat routes:

| Provider     | Gateway Name    | API Key Environment Variable |
| ------------ | --------------- | ---------------------------- |
| OpenAI       | `openai`        | `OPENAI_API_KEY`             |
| Anthropic    | `anthropic`     | `ANTHROPIC_API_KEY`          |
| Groq         | `groq`          | `GROQ_API_KEY`               |
| Perplexity   | `perplexity-ai` | `PERPLEXITY_API_KEY`         |
| Mistral      | `mistral`       | `MISTRAL_API_KEY`            |
| Azure OpenAI | `azure-openai`  | `AZURE_OPENAI_API_KEY`       |
| Grok (xAI)   | `grok`          | `XAI_API_KEY`                |

:::note
The provider-specific `cloudflare-gateway:` routes for Workers AI, Google AI Studio, Cohere, Hugging Face, and Replicate currently send OpenAI Chat Completions requests to incompatible native endpoints. Use Cloudflare's [OpenAI-compatible REST API](https://developers.cloudflare.com/ai-gateway/usage/rest-api/) for models it supports, as shown below for Workers AI. Other native endpoints require a [custom provider](/docs/providers/custom-api).

AWS Bedrock request signing is not implemented by the `cloudflare-gateway` adapter.
:::

## Configuration Options

### Gateway Configuration

| Option            | Type   | Description                                                                   |
| ----------------- | ------ | ----------------------------------------------------------------------------- |
| `accountId`       | string | Cloudflare account ID                                                         |
| `accountIdEnvar`  | string | Custom environment variable for account ID (default: `CLOUDFLARE_ACCOUNT_ID`) |
| `gatewayId`       | string | AI Gateway ID                                                                 |
| `gatewayIdEnvar`  | string | Custom environment variable for gateway ID (default: `CLOUDFLARE_GATEWAY_ID`) |
| `cfAigToken`      | string | Optional gateway authentication token                                         |
| `cfAigTokenEnvar` | string | Custom environment variable for gateway token (default: `CF_AIG_TOKEN`)       |

### Azure OpenAI Configuration

Set `AZURE_OPENAI_API_KEY`, or name another variable with `apiKeyEnvar`. Promptfoo sends the key only in Azure's `api-key` header. Azure OpenAI also requires these settings:

| Option           | Type   | Description                                       |
| ---------------- | ------ | ------------------------------------------------- |
| `resourceName`   | string | Azure OpenAI resource name (required)             |
| `deploymentName` | string | Azure OpenAI deployment name (required)           |
| `apiVersion`     | string | Azure API version (default: `2024-12-01-preview`) |

```yaml
providers:
  - id: cloudflare-gateway:azure-openai:gpt-4
    config:
      accountId: '{{env.CLOUDFLARE_ACCOUNT_ID}}'
      gatewayId: '{{env.CLOUDFLARE_GATEWAY_ID}}'
      resourceName: my-azure-resource
      deploymentName: my-gpt4-deployment
      apiVersion: 2024-12-01-preview
      apiKeyRequired: false
      useDefaultApiKey: false
      headers:
        OpenAI-Organization: ''
```

Set only the destination-specific `AZURE_OPENAI_API_KEY` for this route. Both flags are needed: disabling the key requirement alone does not stop an ambient `OPENAI_API_KEY` from being sent as an unrelated bearer credential. Do not also set `config.apiKey`, which the compatible adapter could use for bearer auth.

### Workers AI Configuration

Use the generic OpenAI provider with Cloudflare's [OpenAI-compatible Workers AI endpoint](https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/) and a supported chat model such as [Llama 3.3 70B](https://developers.cloudflare.com/workers-ai/models/llama-3.3-70b-instruct-fp8-fast/). Keep the Workers AI model ID in the request body and select the gateway with `cf-aig-gateway-id`:

```yaml
providers:
  - id: openai:chat:@cf/meta/llama-3.3-70b-instruct-fp8-fast
    config:
      apiBaseUrl: https://api.cloudflare.com/client/v4/accounts/{{env.CLOUDFLARE_ACCOUNT_ID}}/ai/v1
      apiKeyEnvar: CLOUDFLARE_API_TOKEN
      headers:
        cf-aig-gateway-id: '{{env.CLOUDFLARE_GATEWAY_ID}}'
```

This account API uses a Cloudflare API token with **Account → Workers AI → Read** permission as the bearer credential; a gateway-only token is insufficient. Set `CLOUDFLARE_API_TOKEN` to that token. The `cfAigToken` option above belongs to the provider-specific gateway routes and is not used in this configuration. See [Cloudflare REST authentication](https://developers.cloudflare.com/ai-gateway/usage/rest-api/#authentication).

For third-party models on the same account API, choose a supported model from Cloudflare's provider documentation: [Google AI Studio](https://developers.cloudflare.com/ai-gateway/usage/providers/google-ai-studio/) uses `openai:chat:google-ai-studio/<model>`, and [Cohere](https://developers.cloudflare.com/ai-gateway/usage/providers/cohere/) uses `openai:chat:cohere/<model>`. Cloudflare uses the stored BYOK key under the `default` alias when present and otherwise uses Unified Billing; this route does not send your upstream API key. Review [credential precedence](https://developers.cloudflare.com/ai-gateway/features/unified-billing/#credential-precedence) before switching an existing gateway configuration. The older gateway `/compat` endpoint is [deprecated for single-model calls](https://developers.cloudflare.com/ai-gateway/usage/chat-completion/) and has different authentication options.

### Provider-Specific Options

Only options emitted by the selected Promptfoo adapter and accepted by the exact Cloudflare route are effective. The compatible adapter may also forward ambient `OPENAI_ORGANIZATION`; for a non-OpenAI upstream, deliberately override `OpenAI-Organization` with an empty configured header or remove the ambient value before the run.

```yaml
providers:
  - id: cloudflare-gateway:openai:gpt-5.2
    config:
      accountId: '{{env.CLOUDFLARE_ACCOUNT_ID}}'
      gatewayId: '{{env.CLOUDFLARE_GATEWAY_ID}}'
      temperature: 0.8
      max_tokens: 1000
      top_p: 0.9
```

The `anthropic` route sends the same Messages request as the [Anthropic provider](/docs/providers/anthropic), so Claude options such as `tools`, `thinking`, `effort`, `stop_sequences`, and `output_format` work unchanged:

```yaml
providers:
  - id: cloudflare-gateway:anthropic:claude-sonnet-5
    config:
      thinking: { type: adaptive }
      effort: low
```

## Examples

### Multiple Providers

Compare responses from different providers, all routed through your Cloudflare gateway:

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - 'Explain {{topic}} in simple terms.'

providers:
  - id: cloudflare-gateway:openai:gpt-5.2
    config:
      accountId: '{{env.CLOUDFLARE_ACCOUNT_ID}}'
      gatewayId: '{{env.CLOUDFLARE_GATEWAY_ID}}'

  - id: cloudflare-gateway:anthropic:claude-sonnet-5
    config:
      accountId: '{{env.CLOUDFLARE_ACCOUNT_ID}}'
      gatewayId: '{{env.CLOUDFLARE_GATEWAY_ID}}'

  - id: cloudflare-gateway:groq:openai/gpt-oss-120b
    config:
      accountId: '{{env.CLOUDFLARE_ACCOUNT_ID}}'
      gatewayId: '{{env.CLOUDFLARE_GATEWAY_ID}}'

tests:
  - vars:
      topic: quantum computing
```

### Authenticated Gateway

If your AI Gateway requires authentication:

```yaml
providers:
  - id: cloudflare-gateway:openai:gpt-5.2
    config:
      accountId: '{{env.CLOUDFLARE_ACCOUNT_ID}}'
      gatewayId: '{{env.CLOUDFLARE_GATEWAY_ID}}'
```

### Custom Environment Variables

Use custom environment variable names for different projects or environments:

```yaml
providers:
  - id: cloudflare-gateway:openai:gpt-5.2
    config:
      accountIdEnvar: MY_CF_ACCOUNT
      gatewayIdEnvar: MY_CF_GATEWAY
      apiKeyEnvar: MY_OPENAI_KEY
```

## Gateway URL Structure

The provider constructs the gateway URL in this format:

```
https://gateway.ai.cloudflare.com/v1/{account_id}/{gateway_id}/{provider}
```

For example, with `accountId: abc123` and `gatewayId: my-gateway`, requests to OpenAI would be routed through:

```
https://gateway.ai.cloudflare.com/v1/abc123/my-gateway/openai
```

## Benefits of Using AI Gateway

### Cost Reduction Through Caching

Cloudflare can cache eligible requests when gateway caching is configured. Confirm the cache rules and billing behavior for your route.

### Unified Analytics

View usage across all your AI providers in a single Cloudflare dashboard, making it easier to track costs and usage patterns.

### Rate Limit Protection

Gateway rate limiting returns HTTP 429 for excess requests; it does not queue them or prevent upstream provider failures.

### Logging and Debugging

By default, Gateway logs can store prompt and response bodies. Configure logging, payload collection, Logpush, and retention before sending private eval data. Cloudflare receives gateway traffic and forwards authorized requests to the selected upstream provider.

## See Also

- [Cloudflare AI Gateway Documentation](https://developers.cloudflare.com/ai-gateway/)
- [Cloudflare Workers AI Provider](/docs/providers/cloudflare-ai) - For running models directly on Cloudflare's edge
- [OpenAI Provider](/docs/providers/openai)
- [Anthropic Provider](/docs/providers/anthropic)
