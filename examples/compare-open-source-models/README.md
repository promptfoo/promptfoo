# compare-open-source-models (OpenRouter Model Comparison)

The config sends eight authored requests to four model routes through OpenRouter, for 32 logical target attempts. Four request rows have model-rubric assertions, so grading can add up to 16 model-grader attempts; the other rows have no assertions and should not be counted as demonstrated successes. OpenRouter and the selected upstream model providers receive the routed prompts. A separately selected grader may receive target outputs and rubric context.

## Compare the configured open-source routes

```bash
npx promptfoo@latest init --example compare-open-source-models
cd compare-open-source-models
```

The command above retrieves the installed CLI version's example (falling back to `main`), not this checkout. Inspect the downloaded files before evaluation. For the checkout, see [Run the checked-in version](../README.md#run-the-checked-in-version).

Verify current route availability, upstream selection, data policy, and pricing rather than assuming open weights mean local execution or unrestricted licensing. Start with one target and one authored allowed case, add a task-specific correctness check, and record actual target and grader attempts. Disable sharing if intended, while accounting for local and provider-side retention.
