# compare-gpt-model-tiers (Compare GPT-5.4 model tiers)

Run the same riddles against GPT-5.4, Mini, and Nano, then inspect their answers, estimated costs, and measured latency. Cost and latency thresholds are example criteria, not expected service guarantees.

## Compare GPT model tiers

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example compare-gpt-model-tiers
```

After the [checkout setup](../README.md#run-the-checked-in-version), set `OPENAI_API_KEY` privately and run from the repository root:

```bash
npm run local -- eval -c examples/compare-gpt-model-tiers/promptfooconfig.yaml --filter-first-n 1 --no-cache --no-share
```

The first riddle produces three target requests and up to three separate GPT-6 Luna rubric grades. Without the filter, the config has 45 target cases and up to six rubric grades. OpenAI receives the target prompts and the answers selected for grading; retries can add requests.
