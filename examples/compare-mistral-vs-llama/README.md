# compare-mistral-vs-llama (Mistral and Llama through OpenRouter)

Compare Mistral Small 3.2, Mistral Medium 3.1, and Llama 4 Maverick through OpenRouter. The config includes eight test cases; some cases use a separate Mistral Small rubric judge, also through OpenRouter.

## Compare Mistral and Llama

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example compare-mistral-vs-llama
```

After the [checkout setup](../README.md#run-the-checked-in-version), set `OPENROUTER_API_KEY` privately and begin with two cases from the repository root:

```bash
npm run local -- eval -c examples/compare-mistral-vs-llama/promptfooconfig.yaml --filter-first-n 2 --no-share
```

The filtered run is an ungraded output comparison: its six target cases have no assertions. The full run has 24 target cases and up to 12 grading requests, before retries or cache hits. OpenRouter receives prompts and selected answers and routes them to the upstream providers. Edit `promptfooconfig.yaml` to change the providers or cases.
