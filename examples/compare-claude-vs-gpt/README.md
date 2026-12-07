# compare-claude-vs-gpt (Claude and GPT on riddles)

Compare Claude Sonnet 5 and GPT-5.4 on the same riddles. The checks include expected words, illustrative cost and latency thresholds, a length score, and two model-graded cases.

## Run the Claude and GPT comparison

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example compare-claude-vs-gpt
```

After the [checkout setup](../README.md#run-the-checked-in-version), set `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` privately and start with one riddle from the repository root:

```bash
npm run local -- eval -c examples/compare-claude-vs-gpt/promptfooconfig.yaml --filter-first-n 1 --no-cache --no-share
```

That filtered run normally makes two target requests and two GPT-6 Luna grading requests. An uncached full run has 30 target cases and up to four grading requests, before retries. Claude responses in rubric-graded cases are also sent to OpenAI. Remove the filter to run all 15 riddles. The latency assertion measures elapsed time; it does not set a request timeout.
