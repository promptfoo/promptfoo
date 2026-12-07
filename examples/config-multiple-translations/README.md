# config-multiple-translations (Expand translation cases with arrays or scenarios)

Inspect the Cartesian product of two languages and two phrases across two prompt templates. The default uses Echo and eight local checks; it does not translate the text or grade translation quality.

## Run the translation fixture

The published `0.126.0` copy does not contain this checked-in Echo starter. Do not evaluate that released copy as this version. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example config-multiple-translations
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/config-multiple-translations/promptfooconfig.yaml --no-share
```

For an actual translation trial, set `OPENAI_API_KEY` and opt into the scenario config:

```bash
npm run local -- eval -c examples/config-multiple-translations/promptfooconfig-scenarios.yaml --no-share
```

Three languages and three phrases across two templates produce 18 OpenAI target cases before retries or cache hits. Local case-insensitive checks look for the supplied reference phrase; a valid alternative translation can fail. No embedding or separate model grader is used.
