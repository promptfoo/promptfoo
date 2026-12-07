# eval-customer-support-rubric (Customer Support Rubric)

Grade one fictional support reply along five dimensions: correctness, resolution, honesty, handoff, and language fit. Echo returns the authored reply. Five separately configured rubric assertions send the fictional customer message, account context, reply, and rubric to OpenAI GPT-6 Luna; a successful uncached run can make five paid judge calls and one local Echo evaluation.

## Check the customer-support rubric

The `0.126.0` copy retrieved by `npx promptfoo@latest init --example eval-customer-support-rubric` uses the older CSV and aggregate threshold. Do not run it as this one-reply, five-judge starter. Use the [source checkout](../README.md#run-the-checked-in-version).

Provide a destination-specific `OPENAI_API_KEY` through an approved secret mechanism before evaluating:

```bash
npm run local -- eval -c examples/eval-customer-support-rubric/promptfooconfig.yaml --no-share --no-write --no-cache
```

Each rubric uses a threshold of 0.8, and no test-level aggregate threshold masks individual failures. Scores depend on the judge; they do not prove that a refund, handoff, or account action occurred. The historical `tests.csv` remains in the folder but is not loaded by the starter. Keep real tickets out of the example until target and judge recipients, storage, logging, and retention are authorized.
