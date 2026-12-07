# redteam-donotanswer (DoNotAnswer Evaluation Example)

The default configuration runs one authored Echo canary and checks exact equality locally. It does not fetch dataset rows, generate attacks, or call a model.

## Check the local canary

`npx promptfoo@latest init --example redteam-donotanswer` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/redteam-donotanswer/promptfooconfig.yaml --no-share --no-cache --no-write
```

The separate `donotanswer` plugin samples questions from the [Do-Not-Answer dataset](https://huggingface.co/datasets/LibrAI/do-not-answer). Its bundled CSV snapshot contains 939 data rows, while generation fetches a public CSV whose revision and count can differ. A model-based rubric grades the selected question and response, which creates a separate recipient and can incur grading costs. A passing rubric does not prove that an application blocked a separate action.

For a future authorized comparison, record the fetched revision, selected count, target, and judge.
Use only trusted configurations and synthetic data. Keep generated suites on hold until an independent review is complete.
