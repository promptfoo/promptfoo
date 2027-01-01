---
sidebar_label: YORIAI
sidebar_position: 102
title: Compare judge votes with YORIAI
description: Compare the votes of multiple model graders in a Promptfoo results file with YORIAI. Check for missing votes and use reference labels to measure judge accuracy.
---

# Compare judge votes with YORIAI

[YORIAI](https://github.com/ogasurfproject-jpg/yoriai) reads a Promptfoo JSON export and estimates how much the judges' pass and fail votes overlap. You can analyze a saved eval without calling the judges again.

## Name each judge

Use the [multi-judge voting example](/docs/guides/llm-as-a-judge#multi-judge-voting) and give each `llm-rubric` assertion a distinct `metric`. Keep the same metric for that judge across test cases. Each test, prompt and provider combination is a separate question. Measurement requires at least two questions. To extend the single-row example, move its `assert` list to `defaultTest.assert` and add another test with a different article.

YORIAI counts each supported model-graded assertion inside an [assert-set](/docs/configuration/expected-outputs/deterministic#assert-set) once. It ignores the aggregate verdict and deterministic checks such as `contains`. A grader error marked with `metadata.graderError` contributes no vote.

## Measure the panel

If you need a new export, run the eval first. Hosted judges can incur charges. Keep the results file private because it can contain prompts and responses.

```bash
promptfoo eval --no-share -o results.json
```

Run the measurement on the saved file.

```bash
npx yoriai@0.16.3 measure results.json --from promptfoo
```

The `reading` field compares the effective voter count with two baselines. One shuffles each judge's votes across questions. The other shuffles each question's votes across judges. A count below the second baseline's range suggests that some judges vote alike more often than the difficulty of the questions alone explains.

For two judges voting on every question, identical votes yield one effective voter. Opposite votes also yield one. Agreement on half the questions yields two. Check for missing votes before comparing panels, since judges who grade different questions can appear independent.

## Add the right answers

To check accuracy, give each test a unique `id` variable and supply a CSV file with the columns `question,label`. For one prompt and provider, each row pairs that ID with `pass` or `fail`. With multiple prompts or providers, use the [question names in the conversion guide](https://github.com/ogasurfproject-jpg/yoriai/blob/v0.16.3/CONVERT.md#32-questions).

```bash
npx yoriai@0.16.3 measure results.json --from promptfoo --question-var id --gold gold.csv
```

Compare each judge's accuracy with the majority's accuracy. Judges can agree on an incorrect answer.

## Limits

- Small samples and grader errors can change the result substantially. Inspect the individual votes before setting a threshold.
- Installation requires network access. Measurement runs locally by default. The optional `--receipt` and `--publish` flags send votes to YORIAI and record a measurement in a public log.
