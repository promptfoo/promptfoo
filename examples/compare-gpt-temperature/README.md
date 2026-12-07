# compare-gpt-temperature (Compare temperature settings)

Send the same prompts to GPT-6 Luna at temperatures 0 and 1, with reasoning effort disabled. Compare the answers and the checks they pass; a single run cannot establish how variable either setting is.

## Compare temperature settings

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example compare-gpt-temperature
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
# Set OPENAI_API_KEY before evaluating.
npm run local -- eval -c examples/compare-gpt-temperature/promptfooconfig.yaml --filter-first-n 2 --no-cache --no-share
```

The filtered run makes four OpenAI target requests and uses local checks. The full 11-case config makes 22 target requests and up to eight separate GPT-6 Luna rubric grades, before retries. Rubric grading sends the selected answers to OpenAI.
