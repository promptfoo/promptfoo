# eval-named-metrics (Named Metrics)

Render assertion metric names from test variables and define a derived aggregate. Two prompts applied to five authored rows create ten paid OpenAI target evaluations. The shared `llm-rubric` can add ten judge calls through an unspecified default judge; the final row also uses similarity and can make up to four embedding requests across the two prompts. Choose and approve the judge and embedding recipients before running.

## Collect named metrics

```bash
npx promptfoo@latest init --example eval-named-metrics
cd eval-named-metrics
```

`metric: '{{speechStyle}}Style'` produces names such as `pirateStyle` and `nauticalStyle`. Static assertions emit `Consistency`, `Length`, and `Relevance`; `DoubleConsistency` derives from the aggregated `Consistency` value as results accumulate. These names organize scores, not evidence of stylistic correctness. After selecting available providers and a budget, run with `--no-share` and decide whether local result writes, caches, and exports are appropriate.
