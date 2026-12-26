# provider-quiverai (QuiverAI SVG Generation, Vectorization & Pipelines)

Compare QuiverAI models on text prompts or shared reference images. A separate example generates a raster with GPT Image and vectorizes it with QuiverAI. All three use an LLM rubric to score the SVGs.

## Setup

```bash
export QUIVERAI_API_KEY=your-api-key
export OPENAI_API_KEY=your-openai-key  # Required for the pipeline + llm-rubric grader
npx promptfoo@latest init --example provider-quiverai
```

## Run the generation suite

```bash
npx promptfoo@latest eval
```

This compares Arrow 2.5, Arrow 2.5 Telos, and an Arrow 2.5 variant with `instructions` style guidance side-by-side.

## Run the vectorize suite

```bash
npx promptfoo@latest eval -c promptfooconfig.vectorize.yaml
```

Converts raster reference images into SVGs with both Arrow 2.5 and Arrow 2.5 Telos so you can compare fidelity.
The sample inputs are repo-hosted fixtures, which keeps the walkthrough stable
when third-party image hosts change behavior.

## Run the GPT Image 2.6 Flare → QuiverAI pipeline

```bash
npx promptfoo@latest eval -c promptfooconfig.pipeline.yaml
```

Chains OpenAI `gpt-image-2.6-flare` (high-quality raster) with the QuiverAI vectorize endpoint to produce a coherent red-panda icon set. The pipeline is a custom JS provider in [`pipeline-provider.cjs`](pipeline-provider.cjs); each call hits both APIs serially, so expect longer wall-clock times than a single-provider eval.

Each pipeline call generates and pays for a new raster. Override `imageModel` and `vectorizeModel` in the provider config to change models. To compare vectorizers on the same input, use the vectorize suite. Before starting, confirm that your QuiverAI project key allows the selected models using `GET /v1/models`. See [QuiverAI pricing](https://docs.quiver.ai/developers/pricing) for token rates. The pipeline reports usage for the SVG step in `metadata.vectorizeUsage`.

Omit `temperature`, `top_p` and `presence_penalty` for Telos.

## What This Example Shows

- **Generation**: text → SVG with three side-by-side providers
- **Vectorization**: image → SVG with the `quiverai:vectorize:<model>` route
- **Pipeline**: a custom JS provider that chains GPT Image 2.6 Flare + QuiverAI vectorize
- `is-xml` to validate SVG structure
- `llm-rubric` with a custom `rubricPrompt` for SVG-specific evaluation
- Streaming on by default for faster generation

## Common Configuration Options

| Option              | Endpoint  | Description                                                  |
| ------------------- | --------- | ------------------------------------------------------------ |
| `instructions`      | generate  | Style guidance separate from the prompt                      |
| `references`        | generate  | Reference images: URL string, `{ url }`, or `{ base64 }`     |
| `n`                 | generate  | Number of outputs per request (1–16)                         |
| `image`             | vectorize | Override image input from prompt (`{ url }` or `{ base64 }`) |
| `auto_crop`         | vectorize | Crop to the dominant subject before vectorization            |
| `target_size`       | vectorize | Square resize target in pixels (128–4096)                    |
| `temperature`       | both      | Randomness (0–2, default 1)                                  |
| `max_output_tokens` | both      | Output token cap (1–65,536)                                  |
| `stream`            | both      | Set `false` to enable response caching                       |

## Learn More

- [QuiverAI Provider Documentation](https://www.promptfoo.dev/docs/providers/quiverai)
- [QuiverAI API Documentation](https://docs.quiver.ai)
