# eval-summarization (Summarization)

Summarize one fictional service-hours notice with GPT-6 Luna. Local checks look for two times and a length limit; they do not prove that the summary is complete, faithful, or useful.

## Run the summarization eval

The published `0.126.0` example predates the reviewed configuration in this checkout. Retrieve the released copy only for separate inspection; do not evaluate it as this version:

```bash
npx promptfoo@latest init --example eval-summarization
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
# Set OPENAI_API_KEY privately before evaluating.
npm run local -- eval -c examples/eval-summarization/promptfooconfig.yaml --no-share
```

The default sends the synthetic notice to OpenAI once before retries and uses no separate judge. Historical files under `articles/` are not loaded; their provenance and redistribution rights have not been independently verified. Results may be stored locally.
