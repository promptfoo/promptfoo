# provider-cohere-benchmark (Cohere Benchmark)

Compare how Cohere Command A, GPT-6 Luna, and Claude Haiku 4.5 summarize the same synthetic three-term agreement. Command A separately judges each summary against the supplied terms; the judge is a model, not a legal review.

## Set up the summarization comparison

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout:

```bash
npx promptfoo@latest init --example provider-cohere-benchmark
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
# Set COHERE_API_KEY privately before evaluating.
# Set OPENAI_API_KEY privately before evaluating.
# Set ANTHROPIC_API_KEY privately before evaluating.
npm run local -- eval -c examples/provider-cohere-benchmark/promptfooconfig.yaml --filter-first-n 1 --no-share
```

The one-case run normally makes three target calls and three paid Cohere grading calls before retries. Cohere, OpenAI, and Anthropic each receive the fictional agreement; Cohere also receives each model's summary and the rubric. Run without `--filter-first-n 1` for both agreements: six target evaluations and up to six grading calls. Results may be retained locally, and provider retention policies apply. Do not replace the synthetic material with a confidential contract without reviewing those destinations.
