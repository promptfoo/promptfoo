---
title: AssetFeed
sidebar_label: AssetFeed
description: Configure AssetFeed OCR and embedding models in promptfoo using the OpenAI-compatible provider, with image inputs and similarity assertions.
---

# AssetFeed

[AssetFeed](https://assetfeed.com) serves an OCR model and an embedding model through an OpenAI-compatible API. Use promptfoo's [OpenAI provider](/docs/providers/openai/) with AssetFeed's endpoint and API key. You can try both models in the browser at [assetfeed.com/models](https://assetfeed.com/models).

| Model                          | Use                                        | Page                                                                       |
| ------------------------------ | ------------------------------------------ | -------------------------------------------------------------------------- |
| `assetfeed/assetfeed-ocr-v1`   | Text from images, through chat completions | [assetfeed.com/models/ocr](https://assetfeed.com/models/ocr)               |
| `assetfeed/assetfeed-embed-v1` | Embeddings, 1024, 512 or 256 dimensions    | [assetfeed.com/models/embeddings](https://assetfeed.com/models/embeddings) |

## Setup

Create a key at [assetfeed.com/api-keys](https://assetfeed.com/api-keys) and set `ASSETFEED_API_KEY` in your shell, or load it from a file with `--env-file`. Plans and credits are listed at [assetfeed.com/pricing](https://assetfeed.com/pricing). Free accounts get 100 credits a month; requests paid for with free-plan credits may be stored for up to 24 months and used to train AssetFeed models ([inference data policy](https://assetfeed.com/inference-data-policy)).

```yaml
providers:
  - id: openai:chat:assetfeed/assetfeed-ocr-v1
    config:
      apiBaseUrl: https://api.assetfeed.com/api/v1/models
      apiKeyEnvar: ASSETFEED_API_KEY
      headers:
        OpenAI-Organization: ''
      omitDefaults: true
```

`apiBaseUrl` overrides OpenAI endpoint environment variables. `apiKeyEnvar` selects only `ASSETFEED_API_KEY`; a missing key does not fall back to `OPENAI_API_KEY`. The empty `OpenAI-Organization` header overrides any inherited `OPENAI_ORGANIZATION` value. `omitDefaults: true` leaves out promptfoo's default `temperature` and `max_tokens`.

## OCR

`assetfeed-ocr-v1` returns the text in the images of a chat message. Send the images as `image_url` parts, either as `http(s)` URLs or as base64 data URLs. A request can hold up to 8 images of up to 15 MB each, in png, jpeg, webp or gif format. The model does not stream.

Use a JSON chat prompt and a variable for the image. Promptfoo reads a `file://` image variable and turns it into a base64 data URL:

```yaml
prompts:
  - |
    [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": "{{image}}"}}]}]

tests:
  - vars:
      image: file://receipt.png
    assert:
      - type: icontains
        value: TOTAL
```

For an image that is already online, set the variable to its `https://` URL instead.

## Embeddings

Use `assetfeed-embed-v1` for [similarity assertions](/docs/configuration/expected-outputs/similar/):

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
```

The model takes up to 64 inputs per request. Queries are truncated at 512 tokens and documents at 1024 tokens. To set the vector size or the AssetFeed `input_type` field (`query` or `document`), put them under `passthrough`:

```yaml
config:
  passthrough:
    dimensions: 512
```

API reference: [assetfeed.com/models/embeddings/api](https://assetfeed.com/models/embeddings/api).

## Example

The [provider-assetfeed example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-assetfeed) reads a receipt image with the OCR model and grades the text with AssetFeed embeddings, using the same API key.
