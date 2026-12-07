# google-aistudio-gemini (Compare Gemini and Gemma)

Compare Gemini 3.8 Flash and Gemma 4 on one average-speed problem. Gemini loads a system instruction from a file, and a local equality assertion checks each answer against `52.5`. There is no separate model judge.

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

## Run the eval

Set `GOOGLE_API_KEY` or `GEMINI_API_KEY` to a [Gemini API key](https://ai.google.dev/gemini-api/docs/api-key), then run:

```sh
npx promptfoo@latest init --example google-aistudio-gemini
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
# Set GOOGLE_API_KEY before evaluating.
npm run local -- eval -c examples/google-aistudio-gemini/promptfooconfig.yaml --no-share
```

The default has two paid Google target cases before retries or cache hits. To try image input, run the separate one-case config:

```bash
npm run local -- eval -c examples/google-aistudio-gemini/promptfooconfig.image.yaml --no-share
```

It sends the bundled synthetic red PNG to Google and checks the answer text. The check does not inspect Google's internal image processing. The default Gemini provider loads `system-instruction.txt` with `config.systemInstruction: file://system-instruction.txt`. Check the [Gemini API lifecycle](https://aistudio.google.com/docs/deprecations) before changing model IDs; routes and prices can differ after an alias redirect.
