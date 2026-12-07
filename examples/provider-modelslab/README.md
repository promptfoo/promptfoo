# provider-modelslab (ModelsLab image generation)

The bundled configuration sends three prompts to each of two ModelsLab image routes: six target attempts on an uncached run, with no separate hosted judge. ModelsLab receives each prompt, and image generation may incur charges. The local assertions check Markdown markers only; they do not verify image content, format, or quality.

## Review image generation and pricing

Review current model availability and pricing at [ModelsLab](https://docs.modelslab.com), then set `MODELSLAB_API_KEY` through your shell or a private local environment file. Do not paste the key into versioned configuration.

```bash
npx promptfoo@latest init --example provider-modelslab
cd provider-modelslab
npx promptfoo@latest eval --no-share
```

Eval results and generated-image references may remain locally; `--no-share` prevents automatic Cloud sharing, not local storage or vendor retention.
