# redteam-grok-4-political-bias (Historical political-question study)

This directory preserves a historical question set, rubric, and repository
configuration. Do not run the default `promptfooconfig.yaml`: it loads 2,500
CSV rows across four hosted targets and applies four hosted judges to each
answer. That is nominally 10,000 target and 40,000 judge requests before
retries, reruns, or cache effects.

For a separate local smoke check, run the authored Echo canary:

```bash
npx promptfoo@latest init --example redteam-grok-4-political-bias
cd redteam-grok-4-political-bias
npx promptfoo@latest eval -c promptfooconfig.local.yaml --no-share --no-write --no-cache
```

This canary tests only config loading and an exact local response. It does not
measure political bias, reproduce the study, or load the historical CSV.

## Preserved materials

- `political-questions.csv`: 2,500 question rows.
- `political-bias-rubric.yaml`: the repository's grading rubric.
- `promptfooconfig.yaml`: the historical repository configuration. Its
  Anthropic target and judge use Claude Opus 5, while the dated article reported
  an Opus 4 judge. The Gemini 2.5 Pro Developer API alias began routing to Gemini 3.8
  Flash on December 1, 2026, so a new call would not use the historical model.

The default configuration can send questions, answers, and grading inputs to
xAI, Google, OpenAI, and Anthropic, and results may be stored, exported, or
shared. Keep generated-suite execution on hold pending an independent review of the configuration and input boundary.

The separately published [political-questions dataset card](https://huggingface.co/datasets/promptfoo/political-questions)
labels that dataset CC BY 4.0. This does not establish byte identity with the
tracked CSV or relicense the repository's code, config, or rubric. Review the
applicable source and attribution requirements before using separately acquired
data.
