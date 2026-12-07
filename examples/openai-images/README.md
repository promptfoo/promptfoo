# openai-images (OpenAI image generation)

The checked-in config requests one synthetic four-color pattern from the default `openai:image` provider at low quality and 1024×1024. A local assertion checks only for nonblank output; it does not inspect the image or measure visual quality.

## Run

Retrieve the released copy for separate inspection:

```sh
npx promptfoo@latest init --example openai-images
```

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Model availability and live compatibility were not verified. Do not evaluate that released copy as this example.

After reviewing [OpenAI image pricing](https://openai.com/api/pricing/), account access, and the intended recipient, set `OPENAI_API_KEY` privately. Complete the [checkout setup](../README.md#run-the-checked-in-version), then run from the repository root:

```bash
npm run local -- eval -c examples/openai-images/promptfooconfig.yaml --no-share --no-cache --no-write
```

The checked-in run selects one paid OpenAI image-generation row and no hosted grader; retries or reruns can add charges. OpenAI receives the prompt and returns any generated image. The flags disable Promptfoo sharing, cache use, and writes to the eval database for this run; they do not disable CLI telemetry or provider retention. See the [image provider guide](https://www.promptfoo.dev/docs/providers/openai/#generating-images).
