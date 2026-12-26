---
title: CometAPI
description: 'Configure CometAPI as a Promptfoo gateway, choose an adapter-supported endpoint, and review credentials, upstream recipients, and current model availability.'
sidebar_label: CometAPI
---

# CometAPI

The `cometapi` provider sends requests to [CometAPI](https://www.cometapi.com/) through selected OpenAI-compatible endpoints. CometAPI and the upstream model service can receive the prompt or media. Check CometAPI's current catalog for the exact endpoint and model before running a paid request.

## Setup

First, set the `COMETAPI_KEY` environment variable with your CometAPI API key:

```bash
export COMETAPI_KEY=your_api_key_here
```

You can obtain an API key from the [CometAPI console](https://www.cometapi.com/console/token).

Prefer `COMETAPI_KEY` or a dedicated `config.apiKeyEnvar`; do not select an unrelated OpenAI key. The compatible adapter can also inherit ambient OpenAI organization metadata, so explicitly clear `OpenAI-Organization` for this destination if `OPENAI_ORGANIZATION` is set.

## Configuration

The provider uses the following syntax:

```yaml
providers:
  - cometapi:<type>:<model>
```

Where `<type>` can be:

- `chat` - `/v1/chat/completions`, with text or image input supported by the selected model
- `completion` - `/v1/completions`
- `embedding` - `/v1/embeddings`
- `image` - `/v1/images/generations`, returning a completed Images API response

You can also use `cometapi:<model>` which defaults to chat mode.

Choose a model that supports the selected endpoint. CometAPI's [GPT-6 Astra tool-calling guidance](https://apidoc.cometapi.com/api/text/chat) uses the [OpenAI Responses API](https://apidoc.cometapi.com/api/text/responses) at `/v1/responses`, and its [FLUX.2 Pro quickstart](https://apidoc.cometapi.com/quickstarts/image/flux-api) requires task submission and polling. The `cometapi:` modes above do not implement those flows. A [custom provider](/docs/providers/custom-api/) can use their required endpoints and handle polling.

### Examples

The following is a template, not a verified model deployment. Replace `AVAILABLE_CHAT_MODEL` with a current CometAPI model that supports `/v1/chat/completions`:

```yaml
providers:
  - id: cometapi:chat:AVAILABLE_CHAT_MODEL
    config:
      apiKeyEnvar: COMETAPI_KEY
      headers:
        OpenAI-Organization: ''
      max_completion_tokens: 256
prompts:
  - 'Reply with exactly: ready'
tests:
  - assert:
      - type: equals
        value: ready
```

An uncached run normally makes one gateway target request and no hosted grading request. Retries can add attempts. Run with `--no-share` to prevent automatic Cloud sharing; local results, cache, and CometAPI or upstream storage remain separate.

## Examples

Initialize the companion example with `npx promptfoo@latest init --example provider-cometapi`, then inspect its configuration and current model availability before running it.

### Command Line Usage

Use the reviewed configuration above with `npx promptfoo eval -c promptfooconfig.yaml --no-share` after replacing the model placeholder.

### Configuration Examples

For image generation, choose a model whose endpoint returns a completed Images API response. For image input, provide a structured chat message with an `image_url` part and an authorized image source; a URL written only in a text prompt remains text. An external image host may also receive a fetch from the gateway or model service. Do not assume a task-submission/polling API works with the synchronous image adapter.

## Available Models

Browse the [CometAPI pricing and model page](https://www.cometapi.com/pricing/) or use the authenticated model catalog from a trusted client. Avoid exposing the gateway key in command-line arguments or verbose logs.

Use the exact CometAPI model ID with the matching type prefix from the configuration section. Check that model's API reference for endpoint and feature support. For example, the [GPT Image quickstart](https://apidoc.cometapi.com/quickstarts/image/gpt-image-api) returns a completed `b64_json` image, while FLUX.2 Pro requires the asynchronous flow described above.

## Environment Variables

| Variable       | Description                                                                                    |
| -------------- | ---------------------------------------------------------------------------------------------- |
| `COMETAPI_KEY` | Your CometAPI key. Get one at [CometAPI console token](https://www.cometapi.com/console/token) |
