# config-multishot (Compare two chat prompt templates)

Inspect two JSON message templates that ask the same World Series question with different system instructions. Echo returns the rendered messages for four years, giving eight ungraded local outputs. Despite the directory name, these templates do not contain few-shot answer examples.

## Check the multishot fixture

The published `0.126.0` copy does not contain this checked-in Echo starter. Do not evaluate that released copy as this version. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example config-multishot
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/config-multishot/promptfooconfig.yaml --no-share
```

To send the eight cases to a hosted model, set `OPENAI_API_KEY` and explicitly override the provider with `--providers openai:gpt-6-luna`.
