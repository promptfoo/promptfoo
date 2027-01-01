---
title: CometAPI
description: Select CometAPI's chat, Responses, completion, embedding or image endpoint and configure credentials in Promptfoo.
sidebar_label: CometAPI
---

# CometAPI

The `cometapi` provider lets you use [CometAPI](https://www.cometapi.com/?utm_source=promptfoo&utm_campaign=integration&utm_medium=integration&utm_content=integration) via OpenAI-compatible endpoints.

## Setup

First, set the `COMETAPI_KEY` environment variable with your CometAPI API key:

```bash
export COMETAPI_KEY=your_api_key_here
```

You can obtain an API key from the [CometAPI console](https://www.cometapi.com/console/token).

You can also supply `config.apiKey` or select a credential variable with `config.apiKeyEnvar`. CometAPI does not fall back to `OPENAI_API_KEY` by default; set `apiKeyEnvar: OPENAI_API_KEY` to use that variable explicitly.

To use a trusted proxy, set `config.apiBaseUrl` and select its credential with `config.apiKeyEnvar` or `config.apiKey`. For a proxy without authentication, set `config.apiKeyRequired: false`. The default gateway key is only used on the gateway's HTTPS origin.

## Configuration

The provider uses the following syntax:

```yaml
providers:
  - cometapi:<type>:<model>
```

Where `<type>` can be:

- `chat` - `/v1/chat/completions`, with text or image input supported by the selected model
- `responses` - `/v1/responses`
- `completion` - `/v1/completions`
- `embedding` - `/v1/embeddings`
- `image` - `/v1/images/generations`, returning a completed Images API response

The shorthand `cometapi:<model>` selects chat. For example, use `cometapi:claude-sonnet-5-6` or `cometapi:claude-opus-5-6` if your account lists it at `GET /v1/models`. Promptfoo omits unsupported sampling settings and forced tool choices on these IDs.

Check the [CometAPI catalog](https://api.cometapi.com/api/models) for each model's endpoint. Use [Responses](https://apidoc.cometapi.com/api/text/responses) for models that require it, including GPT-6.3 Astra.

```yaml
providers:
  - id: cometapi:responses:gpt-6.3-astra
    config:
      reasoning: { effort: low }
      max_output_tokens: 4096
      store: false
```

For an asynchronous job such as [FLUX.2 Pro](https://apidoc.cometapi.com/quickstarts/image/flux-api), use a [custom provider](./custom-api.md) to submit and poll the job.

### Examples

**Chat Models (default):**

```yaml
providers:
  - cometapi:chat:gpt-6.1-terra
  - id: cometapi:chat:claude-sonnet-5
    config:
      max_tokens: 4096
  - cometapi:chat:your-chat-model
  # Or use default chat mode
  - cometapi:gpt-6.1-terra
```

**Image Generation Models:**

```yaml
providers:
  - cometapi:image:gpt-image-2.6-sunburst
  - cometapi:image:your-image-model
```

**Text Completion Models:**

```yaml
providers:
  - cometapi:completion:your-completion-model
```

**Embedding Models:**

```yaml
providers:
  - cometapi:embedding:text-embedding-3-small
  - cometapi:embedding:your-embedding-model
```

Each mode accepts its corresponding OpenAI-compatible configuration options. Parameter support, image sizes, tool calling, and output formats depend on the selected CometAPI model. Confirm those details in its API reference before using or replacing an example ID:

```yaml
providers:
  - id: cometapi:chat:gpt-6.1-terra
    config:
      reasoning_effort: none
      max_completion_tokens: 512
  - id: cometapi:image:gpt-image-2.6-sunburst
    config:
      n: 1
      size: '1024x1024'
      quality: 'medium'
```

## Examples

You can run the included example configuration:

```bash
npx promptfoo@latest init --example provider-cometapi
```

### Command Line Usage

**Text Generation:**

```bash
npx promptfoo@latest eval --prompts "Write a haiku about AI" -r cometapi:chat:gpt-6.1-terra
```

**Image Generation:**

```bash
npx promptfoo@latest eval --prompts "A futuristic robot in a garden" -r cometapi:image:gpt-image-2.6-sunburst
```

For image input, use a message with an `image_url` content part, as shown in the vision configuration below. A URL in a plain text prompt is sent as text.

### Configuration Examples

**Image Generation with Custom Parameters:**

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
providers:
  - id: cometapi:image:gpt-image-2.6-sunburst
    config:
      size: '1536x1024'
      quality: 'high'
      n: 1

prompts:
  - 'A {{style}} painting of {{subject}}'

tests:
  - vars:
      style: surreal
      subject: floating islands in space
```

**Vision Model Configuration:**

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - |
    [{"role": "user", "content": [
      {"type": "text", "text": {{question | dump}}},
      {"type": "image_url", "image_url": {"url": {{image_url | dump}}}}
    ]}]

providers:
  - id: cometapi:chat:gpt-6.1-terra
    config:
      reasoning_effort: none
      max_completion_tokens: 1000
      temperature: 0.3

tests:
  - vars:
      image_url: 'https://example.com/chart.png'
      question: 'What insights can you draw from this data?'
```

## Available Models

List the IDs available to your account.

```bash
curl -H "Authorization: Bearer $COMETAPI_KEY" https://api.cometapi.com/v1/models
```

Or browse models on the [CometAPI pricing page](https://www.cometapi.com/pricing/).

Use the exact CometAPI model ID with the matching type prefix from the configuration section. Check that model's API reference for endpoint and feature support. For example, the [GPT Image quickstart](https://apidoc.cometapi.com/quickstarts/image/gpt-image-api) returns a completed `b64_json` image, while FLUX.2 Pro requires the asynchronous flow described above.

## Environment Variables

| Variable       | Description                                                                                    |
| -------------- | ---------------------------------------------------------------------------------------------- |
| `COMETAPI_KEY` | Your CometAPI key. Get one at [CometAPI console token](https://www.cometapi.com/console/token) |
