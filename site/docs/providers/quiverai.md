---
title: QuiverAI Provider
sidebar_label: QuiverAI
description: Generate and vectorize SVG vector graphics with QuiverAI's Arrow models in promptfoo.
sidebar_position: 42
keywords: [quiverai, svg, vector graphics, arrow, image generation, vectorization]
---

# QuiverAI

The [QuiverAI](https://quiver.ai) provider generates and vectorizes SVG graphics with the Arrow family of models. Output is raw SVG markup, which works with text-based assertions like `is-xml`, `contains`, and `llm-rubric`. Promptfoo also indexes valid single-SVG outputs in the Media Library while preserving the original SVG text for assertions and exports.

Two endpoints are supported:

- **Text → SVG** (`quiverai:<model>`) calls `POST /v1/svgs/generations`.
- **Image → SVG** (`quiverai:vectorize:<model>`) calls `POST /v1/svgs/vectorizations`.

## Setup

1. Create an API key in the [QuiverAI Developer Platform](https://app.quiver.ai/settings/api-keys).
2. Set the environment variable:

```bash
export QUIVERAI_API_KEY=your-api-key
```

## Models

Run `GET /v1/models` for the live list. These Arrow models use the supported SVG endpoints:

| Model           | Provider id                | Use case                                  |
| --------------- | -------------------------- | ----------------------------------------- |
| Arrow 2.5       | `quiverai:arrow-2.5`       | Default for generation and vectorization. |
| Arrow 2.5 Telos | `quiverai:arrow-2.5-telos` | Detailed illustrations and diagrams.      |

[QuiverAI retired Arrow 1.x on October 16, 2026](https://docs.quiver.ai/developers/guides/arrow-2-migration). Explicit model IDs pass through unchanged. Replace old IDs with a model enabled for your project key. Check `GET /v1/models` for supported operations. Both `arrow-2` and `arrow-2-telos` also support native SVG routes.

For Telos, omit `temperature`, `top_p` and `presence_penalty` even if you normally set them to the defaults. See [model capabilities](https://docs.quiver.ai/developers/models/arrow-2-5).

## Provider format

```text
quiverai:<model-name>             # text → SVG (default)
quiverai:vectorize:<model-name>   # image → SVG
quiverai:generate:<model-name>    # explicit text → SVG (alias)
```

`quiverai:chat:<model-name>` is a legacy generation alias.

## Text → SVG

```yaml
providers:
  - id: quiverai:arrow-2.5
    config:
      temperature: 0.7
      max_output_tokens: 8192
      instructions: 'flat design, minimal color palette'
```

With reference images (URL string shorthand or `{ url }` / `{ base64 }`):

```yaml
providers:
  - id: quiverai:arrow-2.5
    config:
      references:
        - https://example.com/style-reference.png
        - { url: https://example.com/another.png }
      instructions: 'Match the style of the reference image'
```

### Generation parameters

| Parameter           | Type    | Default | Description                                                                                    |
| ------------------- | ------- | ------- | ---------------------------------------------------------------------------------------------- |
| `instructions`      | string  | —       | Style guidance separate from the prompt                                                        |
| `references`        | array   | —       | Reference images: URL string, `{ url }`, or `{ base64 }`. Limits depend on the selected model. |
| `temperature`       | number  | 1       | Randomness (0–2)                                                                               |
| `top_p`             | number  | 1       | Nucleus sampling (0–1)                                                                         |
| `presence_penalty`  | number  | 0       | Penalize repeated patterns (-2 to 2)                                                           |
| `max_output_tokens` | integer | —       | Maximum output tokens (1–65,536)                                                               |
| `n`                 | integer | 1       | Requested number of SVGs (1–16). The response may contain a different number.                  |
| `stream`            | boolean | true    | Set `false` to enable response caching                                                         |
| `apiKey`            | string  | —       | API key (overrides environment variable)                                                       |
| `apiBaseUrl`        | string  | —       | Custom API base URL                                                                            |

When `n > 1`, multiple SVGs are joined with double newlines and ordered by the response's `index`.

## Image → SVG

The vectorize endpoint converts a raster image (PNG, JPEG, WebP) to SVG. The image can come from the prompt or from `config.image`.

```yaml
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
providers:
  - id: quiverai:vectorize:arrow-2.5
    config:
      auto_crop: true
      target_size: 1024

prompts:
  - '{{image_url}}'

tests:
  - vars:
      image_url: https://example.com/logo.png
    assert:
      - type: is-xml
```

Accepted prompt forms:

- A plain `https://...` URL
- A `data:image/...;base64,...` data URL
- A JSON object string like `{"url": "..."}` or `{"base64": "..."}`
- A raw base64 payload (treated as `{ base64: ... }`)

When using an inline data URL in a YAML config, pass it through a variable such as
`'{{image_data}}'` or set `config.image.base64`. A bare `data:` string in
`prompts:` is interpreted by Promptfoo's prompt loader before the QuiverAI
provider sees it.

You can also provide the image directly in the config and use the prompt for unrelated context:

```yaml
providers:
  - id: quiverai:vectorize:arrow-2.5
    config:
      image:
        url: https://example.com/logo.png
      auto_crop: true
```

### Vectorize parameters

| Parameter           | Type    | Default | Description                                                                |
| ------------------- | ------- | ------- | -------------------------------------------------------------------------- |
| `image`             | object  | —       | Override image input (`{ url }` or `{ base64 }`); falls back to the prompt |
| `auto_crop`         | boolean | false   | Auto-crop to the dominant subject before vectorization                     |
| `target_size`       | integer | —       | Square resize target in pixels (128–4,096)                                 |
| `temperature`       | number  | 1       | Randomness (0–2)                                                           |
| `top_p`             | number  | 1       | Nucleus sampling (0–1)                                                     |
| `presence_penalty`  | number  | 0       | Penalize repeated patterns (-2 to 2)                                       |
| `max_output_tokens` | integer | —       | Maximum output tokens (1–65,536)                                           |
| `stream`            | boolean | true    | Set `false` to enable response caching                                     |
| `apiKey`            | string  | —       | API key (overrides environment variable)                                   |
| `apiBaseUrl`        | string  | —       | Custom API base URL                                                        |

## Streaming

Streaming is on by default. The provider receives `generating`, `reasoning`, and `draft` events while the SVG is being produced and assembles the final SVG from the `content` event(s). Set `stream: false` to use the JSON endpoint and enable response caching.

## Billing and metadata

Arrow 2 and 2.5 report usage in `result.tokenUsage`. For streams this is the last cumulative total received. The provider also reports `metadata.responseId` when available. Only responses with a credit count include `metadata.credits`.

See [QuiverAI pricing](https://docs.quiver.ai/developers/pricing) or `billing.rates` in `GET /v1/models` for input and output rates.

## Pipeline: GPT Image → QuiverAI vectorize

Chaining a high-quality raster generator (such as OpenAI's `gpt-image-2.6-flare`) into QuiverAI's vectorizer is one of the cleanest ways to produce a consistent, editable SVG icon set. Wrap the two calls in a custom JS provider so the pipeline is one provider in your eval and works with normal `is-xml`, `contains`, and `llm-rubric` assertions.

```javascript title="pipeline-provider.cjs"
class GptImageToQuiverPipeline {
  constructor(options = {}) {
    this.providerId = options.id || 'pipeline:gpt-image-2.6-flare->quiverai-vectorize';
    this.config = options.config || {};
  }

  id() {
    return this.providerId;
  }

  async callApi(prompt) {
    // 1. Generate raster with OpenAI gpt-image-2.6-flare.
    const imgRes = await fetch('https://api.openai.com/v1/images/generations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      },
      body: JSON.stringify({
        model: this.config.imageModel || 'gpt-image-2.6-flare',
        prompt,
        size: '1024x1024',
        quality: 'high',
        background: 'auto',
        n: 1,
      }),
    });
    if (!imgRes.ok) {
      throw new Error(`OpenAI image step failed: HTTP ${imgRes.status}`);
    }
    const img = await imgRes.json();
    const rasterB64 = img.data?.[0]?.b64_json;
    if (!rasterB64) {
      throw new Error('OpenAI image step returned no image data');
    }

    // 2. Vectorize with QuiverAI Arrow.
    const svgRes = await fetch('https://api.quiver.ai/v1/svgs/vectorizations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.QUIVERAI_API_KEY}`,
      },
      body: JSON.stringify({
        model: this.config.vectorizeModel || 'arrow-2.5',
        image: { base64: rasterB64 },
        auto_crop: true,
        target_size: 1024,
      }),
    });
    if (!svgRes.ok) {
      throw new Error(`QuiverAI vectorize step failed: HTTP ${svgRes.status}`);
    }
    const svg = await svgRes.json();
    const outputSvg = svg.data?.[0]?.svg;
    if (!outputSvg) {
      throw new Error('QuiverAI vectorize step returned no SVG data');
    }
    return {
      output: outputSvg,
      metadata: { vectorizeUsage: svg.usage, responseId: svg.id },
    };
  }
}

module.exports = GptImageToQuiverPipeline;
```

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - 'Centered icon of {{subject}}, flat vector illustration, bold shapes, minimal palette, clear silhouette.'

providers:
  - id: file://pipeline-provider.cjs
    label: 'GPT Image 2.6 Flare → Arrow 2.5'
    config:
      imageModel: gpt-image-2.6-flare
      vectorizeModel: arrow-2.5
  - id: file://pipeline-provider.cjs
    label: 'GPT Image 2.6 Flare → Arrow 2.5 Telos'
    config:
      imageModel: gpt-image-2.6-flare
      vectorizeModel: arrow-2.5-telos

tests:
  - vars:
      subject: a friendly red panda mascot facing forward
    assert:
      - type: is-xml
      - type: llm-rubric
        value: A clearly recognizable red panda face with reddish-orange fur and dark facial markings.
```

A complete working example, including red-panda-themed prompts and side-by-side Arrow 2.5 / Arrow 2.5 Telos configs, lives at [`examples/provider-quiverai/promptfooconfig.pipeline.yaml`](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-quiverai). The example reports QuiverAI usage in `metadata.vectorizeUsage`. OpenAI bills the raster step separately.

:::tip
Each pipeline call hits two providers serially, so individual evals take longer than a pure generation run. Lower `--max-concurrency` if you start hitting QuiverAI's per-minute rate limit, and prefer `stream: false` on the vectorize step when you want response caching across re-runs.
:::

## Example

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - 'Create a simple SVG icon of: {{subject}}'

providers:
  - id: quiverai:arrow-2.5
    config:
      max_output_tokens: 8192

tests:
  - vars:
      subject: a red heart
    assert:
      - type: is-xml
      - type: llm-rubric
        value: Contains a heart shape in red color

  - vars:
      subject: a yellow star
    assert:
      - type: is-xml
      - type: llm-rubric
        value: Contains a star shape in yellow/gold color
```

:::note
`llm-rubric` assertions require a [grading provider](/docs/configuration/expected-outputs/model-graded/#overriding-the-llm-grader). By default this uses OpenAI, so set `OPENAI_API_KEY` or configure a different grader.
:::

## Troubleshooting

| Error                   | Cause                              | Fix                                                                             |
| ----------------------- | ---------------------------------- | ------------------------------------------------------------------------------- |
| `insufficient_credits`  | Account has no credits             | Add credits at [app.quiver.ai](https://app.quiver.ai)                           |
| `invalid_api_key`       | Key is missing or invalid          | Check `QUIVERAI_API_KEY` is set correctly                                       |
| `rate_limit_exceeded`   | Per-minute rate limit hit          | Reduce `--max-concurrency` or add delays between requests                       |
| `weekly_limit_exceeded` | Org weekly quota hit               | Wait for the rolling weekly window or contact support — retries cannot recover. |
| `account_frozen`        | Account is frozen                  | Contact QuiverAI support                                                        |
| `model_not_found`       | Invalid model name                 | Check model IDs and project permissions in `GET /v1/models`                     |
| `upstream_error`        | Transient upstream dependency fail | Retry — this is usually transient                                               |

Error messages include a `request_id` for debugging with QuiverAI support.

## Environment Variables

| Variable           | Description        |
| ------------------ | ------------------ |
| `QUIVERAI_API_KEY` | API key (required) |

## See Also

- [QuiverAI example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-quiverai) — generation, vectorization, and pipeline configs
- [QuiverAI API docs](https://docs.quiver.ai)
- [Custom JS providers](/docs/providers/custom-api) — the pipeline pattern
- [Configuration Reference](/docs/configuration/reference)
