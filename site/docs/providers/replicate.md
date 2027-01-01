---
sidebar_label: Replicate
description: "Deploy and run open-source AI models in the cloud using Replicate's scalable API for image, text, and audio generation"
---

# Replicate

Replicate is an API for machine learning models. It currently hosts models like [Llama 3 8B Instruct](https://replicate.com/meta/meta-llama-3-8b-instruct), [Gemma](https://replicate.com/google-deepmind/gemma-7b-it), and [Mistral/Mixtral](https://replicate.com/mistralai).

:::info
The Replicate provider in promptfoo uses direct HTTP requests to the Replicate API, so no additional SDK installation is required.
:::

To run a model, specify the Replicate model name and optionally the version:

```
# With specific version (recommended for consistency)
replicate:google-deepmind/gemma-7b-it:2790a695e5dcae15506138cc4718d1106d0d475e6dca4b1d43f42414647993d5

# Without version (uses latest)
replicate:meta/meta-llama-3-8b-instruct
```

:::tip
Use a version hash for community models. [Official models](https://replicate.com/docs/topics/models/official-models) support requests without a version. You can find version IDs on the model's page on Replicate.
:::

## Examples

Use an [official model](https://replicate.com/collections/official) without a version hash. For [Llama 3 8B Instruct](https://replicate.com/meta/meta-llama-3-8b-instruct/api/schema), send plain text and set `max_tokens` to limit the response.

```yaml
providers:
  - id: replicate:meta/meta-llama-3-8b-instruct
    config:
      max_tokens: 1024
```

Here's an example of using Gemma on Replicate. Note that unlike Llama, it does not have a default version, so we specify the model version:

```yaml
providers:
  - id: replicate:google-deepmind/gemma-7b-it:2790a695e5dcae15506138cc4718d1106d0d475e6dca4b1d43f42414647993d5
    config:
      temperature: 0.01
      max_new_tokens: 1024
      prompt:
        prefix: "<start_of_turn>user\n"
        suffix: "<end_of_turn>\n<start_of_turn>model"
```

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

For image models, Replicate receives the prompt with its prefix and suffix. The Markdown image label uses the original prompt.

Replicate text models take a single prompt string. For a [chat-format prompt](/docs/configuration/prompts#chat-format-json), the system message is sent as `system_prompt` and a lone user message is sent as the prompt. A conversation with more user or assistant turns is sent as the JSON text of those turns.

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

Image generators such as SDXL can be used like so:

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - 'Generate an image: {{subject}}'

providers:
  - id: replicate:image:stability-ai/sdxl:7762fd07cf82c948538e41f63f77d685e02b063e37e496e96eefd46c929f9bdc
    config:
      width: 768
      height: 768
      num_inference_steps: 50

tests:
  - vars:
      subject: fruit loops
```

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

## Downloading Generated Images

Replicate normally removes API prediction files after one hour. See its [retention policy](https://replicate.com/docs/topics/predictions/data-retention). Save the image promptly and keep the signed URL private.

The [image generation example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-replicate/image-generation) includes an optional `afterEach` hook. Copy `save-images.cjs` and `image-url.cjs` next to your config, then enable the hook.

```yaml
extensions:
  - file://save-images.cjs:afterEach
```

The hook only fetches HTTPS URLs on Replicate's delivery domain. It rejects redirects, limits downloads to 10 MiB, and checks the declared media type and file signature. It writes accepted files under `images/`. A download failure produces a warning and does not change the evaluation score.
