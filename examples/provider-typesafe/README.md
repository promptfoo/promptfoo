# provider-typesafe (TypeSafe Jev Grading)

Grade two canned support replies with TypeSafe Jev. Echo returns the replies locally, but the six configured rubric/classifier assertions send reply text and criteria to TypeSafe in separate grading requests. A probability threshold is this fixture's decision rule, not independently measured accuracy. Local results can retain replies and scores.

## Configure the hosted grading checks

```bash
npx promptfoo@latest init --example provider-typesafe
cd provider-typesafe
export TYPESAFE_API_KEY=your-scoped-key
npx promptfoo@latest eval --no-share
```

The optional `promptfooconfig.questions.yaml` sends three authored tickets to TypeSafe, grouping three questions into each ticket request. Use authorized synthetic or deidentified tickets and review model version and thresholds before evaluation.
