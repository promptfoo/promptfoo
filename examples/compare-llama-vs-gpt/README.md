# compare-llama-vs-gpt (Compare Llama and GPT)

Evaluate Llama 4 Maverick through Replicate alongside GPT-5.4 and GPT-5.4 Mini through OpenAI. The prompts live in `prompts/`; the test cases and assertions are in `promptfooconfig.yaml`.

## Compare Llama and GPT

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example compare-llama-vs-gpt
```

After the [checkout setup](../README.md#run-the-checked-in-version), set `REPLICATE_API_TOKEN` and `OPENAI_API_KEY` privately and run two cases from the repository root:

```bash
npm run local -- eval -c examples/compare-llama-vs-gpt/promptfooconfig.yaml --filter-first-n 2 --no-share
```

Those first two cases are an ungraded output comparison: they produce six logical target evaluations and have no assertions. Running all eight cases produces 24 logical target evaluations and up to 12 separate GPT-6 Luna rubric grades; Llama answers selected for grading are sent to OpenAI as well as being returned by Replicate. Replicate can poll a prediction more than once. Counts exclude retries and cache hits.
