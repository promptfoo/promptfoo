---
sidebar_label: Replicate
description: 'Call a model hosted on Replicate, configure model-specific prediction inputs, and handle temporary image URLs and downloaded files in Promptfoo evals.'
---

# Replicate

Send prompts to models hosted on Replicate. A prediction can involve a create request followed by polling; it may incur charges even if an evaluation later fails. Replicate receives the submitted prompt and model inputs. Results, prediction URLs, and downloaded files can persist separately in the eval database, cache, exports, or Cloud shares.

The provider uses direct HTTP requests and does not require the Replicate SDK. Select a model from the current [Replicate catalog](https://replicate.com/explore), verify that its input schema accepts `prompt`, and pin a version when the model supports it. A version pin fixes the requested artifact, not the model's continued availability or deterministic output.

```text
replicate:owner/model:version
replicate:image:owner/model:version
```

## Examples

For a bounded image example with a local URL check, see [Replicate image generation](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-replicate/image-generation). For a text model, configure only input parameters supported by its current prediction schema. The adapter supplies the prompt under the `prompt` key.

## Configuration

The Replicate provider supports several [configuration options](https://github.com/promptfoo/promptfoo/blob/main/src/providers/replicate.ts#L24) that can be used to customize the behavior of the models, like so:

| Parameter            | Description                                                   |
| -------------------- | ------------------------------------------------------------- |
| `temperature`        | Controls randomness in the generation process.                |
| `max_length`         | Specifies the maximum length of the generated text.           |
| `max_new_tokens`     | Limits the number of new tokens to generate.                  |
| `top_p`              | Nucleus sampling: a float between 0 and 1.                    |
| `top_k`              | Top-k sampling: number of highest probability tokens to keep. |
| `repetition_penalty` | Penalizes repetition of words in the generated text.          |
| `system_prompt`      | Sets a system-level prompt for all requests.                  |
| `stop_sequences`     | Specifies stopping sequences that halt the generation.        |
| `seed`               | Sets a seed for reproducible results.                         |

:::warning
Not every model supports every completion parameter. Be sure to review the API provided by the model beforehand.
:::

These parameters are supported for all models:

| Parameter       | Description                                                              |
| --------------- | ------------------------------------------------------------------------ |
| `apiKey`        | The API key for authentication with Replicate.                           |
| `prompt.prefix` | String added before each prompt. Useful for instruction/chat formatting. |
| `prompt.suffix` | String added after each prompt. Useful for instruction/chat formatting.  |

Supported environment variables:

- `REPLICATE_API_TOKEN` - Your Replicate API key.
- `REPLICATE_API_KEY` - An alternative to `REPLICATE_API_TOKEN` for your API key.
- `REPLICATE_MAX_LENGTH` - Specifies the maximum length of the generated text.
- `REPLICATE_TEMPERATURE` - Controls randomness in the generation process.
- `REPLICATE_REPETITION_PENALTY` - Penalizes repetition of words in the generated text.
- `REPLICATE_TOP_P` - Controls the nucleus sampling: a float between 0 and 1.
- `REPLICATE_TOP_K` - Controls the top-k sampling: the number of highest probability vocabulary tokens to keep for top-k-filtering.
- `REPLICATE_SEED` - Sets a seed for reproducible results.
- `REPLICATE_STOP_SEQUENCES` - Specifies stopping sequences that halt the generation.
- `REPLICATE_SYSTEM_PROMPT` - Sets a system-level prompt for all requests.

## Images

Request one image from a model whose schema accepts these settings:

```yaml title="promptfooconfig.yaml"
prompts:
  - Four flat color quadrants, red top left, blue top right, green bottom left, yellow bottom right.
providers:
  - id: replicate:image:black-forest-labs/flux-1.1-pro
    config:
      width: 1024
      height: 1024
      aspect_ratio: custom
      output_format: png
tests:
  - assert:
      - type: javascript
        value: typeof output === 'string' && output.trim().length > 0
```

Set `REPLICATE_API_TOKEN` in the environment and run `npx promptfoo@latest eval --no-share`. A nonblank output checks only that the adapter returned a string; use the linked image example to validate the delivery URL or downloaded media. Polling and retries can add HTTP requests.

## Supported Parameters for Images

These parameters are supported for image generation models:

| Parameter             | Description                                                   |
| --------------------- | ------------------------------------------------------------- |
| `width`               | The width of the generated image.                             |
| `height`              | The height of the generated image.                            |
| `refine`              | Which refine style to use                                     |
| `apply_watermark`     | Apply a watermark to the generated image.                     |
| `num_inference_steps` | The number of inference steps to use during image generation. |

:::warning
Not every model supports every image parameter. Be sure to review the API provided by the model beforehand.
:::

Supported environment variables for images:

- `REPLICATE_API_TOKEN` - Your Replicate API key.
- `REPLICATE_API_KEY` - An alternative to `REPLICATE_API_TOKEN` for your API key.

:::warning

Replicate normally removes files from API-created predictions after one hour. See its [data retention documentation](https://replicate.com/docs/topics/predictions/data-retention) for the current policy. A URL returned in an eval result may stop working while copies you download remain on disk.

:::

## Downloading Generated Images

Use the maintained [image-download example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-replicate/image-generation), including its paired `save-images.cjs` and `image-url.cjs` helpers, rather than copying a URL-substring check. The `afterEach` hook accepts a complete Markdown image URL only for HTTPS `replicate.delivery` or its subdomains, rejects redirects, caps downloads at 10 MiB, checks the media type and signature, and writes an opaque filename. It sends no API token with the download.

The hook creates files in its own `images/` directory. `--no-write` controls the eval database and does not suppress these files; review and remove them separately. Run with `--no-share` when the results must not be shared automatically with Cloud.
