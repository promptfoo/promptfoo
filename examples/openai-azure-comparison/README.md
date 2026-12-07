# openai-azure-comparison (OpenAI and Azure Comparison)

Send three prompts to OpenAI's configured `gpt-5.4` chat route and to an Azure OpenAI deployment. An uncached run normally makes six target requests and no judge requests; the config has no assertions. The weather and news questions do not configure browsing, so their answers are not checks of current information.

## Configure both destinations

`npx promptfoo@latest init --example openai-azure-comparison` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. With the [source-checkout prerequisites](../README.md) installed, run the checked-in configuration from the repository root instead.

Set `OPENAI_API_KEY` and `AZURE_API_KEY` in your environment. Replace the reserved `.invalid` Azure host and deployment ID in `promptfooconfig.yaml` with an endpoint and deployment you control. Verify the Azure deployment's actual model and version before treating the outputs as a same-model comparison.

```bash
npm run local -- eval -c examples/openai-azure-comparison/promptfooconfig.yaml --no-cache --no-share
```

OpenAI and Azure each receive their assigned prompts. Promptfoo can save the responses and configuration locally; review them before export or sharing. See the [Azure comparison guide](https://www.promptfoo.dev/docs/guides/azure-vs-openai/) for setup details.
