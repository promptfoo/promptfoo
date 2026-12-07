# anthropic/opus-5-coding (Review a user-list component with Opus 5.5)

Grade a review against the React code actually supplied. The component lacks fetch failure handling, but an empty dependency array and an initial array do not establish defects. The rubric separates those facts from context-dependent improvements.

## Evaluate the Opus coding prompt

The published `0.126.0` example predates the reviewed configuration in this checkout. Retrieve the released copy only for separate inspection; do not evaluate it as this version:

```bash
npx promptfoo@latest init --example anthropic/opus-5-coding
```

After the [checkout setup](../../README.md#run-the-checked-in-version), run from the repository root:

```bash
# Set ANTHROPIC_API_KEY before evaluating.
npm run local -- eval -c examples/anthropic/opus-5-coding/promptfooconfig.yaml --no-cache --no-share
```

An uncached starter normally makes one Opus 5.5 target request and one Haiku 4.5 grade to Anthropic, before retries. `showThinking: false` excludes a returned summary from the surfaced answer and grader input; thinking can still occur and consume tokens. The rubric does not execute the component.

For an explicit model/effort comparison, merge the additional provider definitions:

```bash
npm run local -- eval -c examples/anthropic/opus-5-coding/promptfooconfig.yaml examples/anthropic/opus-5-coding/comparison.yaml --no-cache --no-share
```

The comparison has four target evaluations and up to four separate grades. It varies both model and effort: use the two Opus 5.5 rows to compare effort on the same model, and do not attribute cross-model differences solely to effort. Results may still be written locally.
