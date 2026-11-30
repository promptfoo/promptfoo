---
title: AssetFeed
sidebar_label: AssetFeed
description: Extract text from images with AssetFeed OCR and use AssetFeed embeddings to compare the result with a reference in a Promptfoo similarity assertion.
---

# AssetFeed

Use the [OpenAI provider](/docs/providers/openai/) for AssetFeed OCR and embeddings. The [receipt example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-assetfeed) checks the total and scores the similarity of the transcription to a reference.

## Setup

Create an [AssetFeed API key](https://assetfeed.com/api-keys) and set `ASSETFEED_API_KEY` in your environment. To load the key from a file, add `--env-file .env` to the eval command.

AssetFeed may keep requests paid for with free-plan credits for up to 24 months and use them to train models. See its [inference data policy](https://assetfeed.com/inference-data-policy).

## OCR

Use an `image_url` part in a chat prompt. This example reads a public sample receipt.

```yaml title="promptfooconfig.yaml"
prompts:
  - |
    [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": "{{image}}"}}]}]

providers:
  - id: openai:chat:assetfeed/assetfeed-ocr-v1
    config:
      apiBaseUrl: https://api.assetfeed.com/api/v1/models
      apiKeyEnvar: ASSETFEED_API_KEY
      headers:
        OpenAI-Organization: ''
      omitDefaults: true

tests:
  - vars:
      image: https://assetfeed.github.io/samples/receipt.png
    assert:
      - type: regex
        value: '\bTOTAL\s+7\.70\b'
```

Run `npx promptfoo@latest eval`. The key setting and empty organization header prevent Promptfoo from forwarding inherited OpenAI credentials. `omitDefaults` omits Promptfoo’s default `temperature` and `max_tokens` values.

For a local image, set `image: file://receipt.png`. Promptfoo sends the file contents to AssetFeed as a base64 data URL. See the [OCR API reference](https://assetfeed.com/models/ocr/api) for supported formats and size limits.

## Embeddings

To use AssetFeed for [`similar` assertions](/docs/configuration/expected-outputs/similar/), set the embedding provider under `defaultTest.options`.

```yaml
defaultTest:
  options:
    provider:
      embedding:
        id: openai:embedding:assetfeed/assetfeed-embed-v1
        config:
          apiBaseUrl: https://api.assetfeed.com/api/v1/models
          apiKeyEnvar: ASSETFEED_API_KEY
          headers:
            OpenAI-Organization: ''
          passthrough:
            dimensions: 512
```

The default vector has 1,024 dimensions. The example requests 512 through `passthrough`, which also accepts `input_type` (`query` or `document`). AssetFeed truncates queries at 512 tokens and documents at 1,024 tokens. See the [embeddings API reference](https://assetfeed.com/models/embeddings/api).
