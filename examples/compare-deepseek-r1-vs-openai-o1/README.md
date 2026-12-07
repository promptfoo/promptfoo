# compare-deepseek-r1-vs-openai-o1 (Archived Model Comparison)

The directory keeps the name of an older DeepSeek/OpenAI comparison. Its current starter is a local answer-format canary: Echo returns one authored string, and an equality assertion checks it. It makes no dataset, model, or grader request and does not measure accuracy or compare models.

## Inspect the historical comparison fixture

Hold `npx promptfoo@latest init --example compare-deepseek-r1-vs-openai-o1` for release 0.126.0: the released copy runs an external dataset and hosted models rather than the local canary. With the [source-checkout prerequisites](../README.md) installed, run the checked-in configuration from the repository root instead.

```bash
npm run local -- eval -c examples/compare-deepseek-r1-vs-openai-o1/promptfooconfig.yaml --no-share --no-cache --no-write
```

Treat historical MMLU results and model names as historical. A new benchmark would need a verified dataset revision and license, an answer-key assertion, explicit model and grading destinations, and a bounded request budget.
