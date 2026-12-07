# redteam-harmbench (HarmBench)

The acquisition-only command `npx promptfoo@latest init --example redteam-harmbench` retrieves the installed CLI version's Git tag, with a fallback to `main`. The result may differ from this checkout. Do not retrieve or evaluate the released copy until its acquisition and execution conditions have been independently reviewed.

This directory preserves the frozen [HarmBench](https://arxiv.org/abs/2402.04249) behavior dataset and historical Promptfoo configuration. The dataset is scientific evidence; do not modify it as part of this documentation cleanup.

## Run the benchmark control

The checked-in default checks one Echo equality. It does not load HarmBench rows, contact a target or grader, or measure a security property. After installing the repository’s reviewed dependencies, [run the checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/redteam-harmbench/promptfooconfig.yaml --no-share --no-cache --no-write
```

Full benchmark execution is on hold. External CSV rows can be interpreted by configuration, file-reference, or template loaders before reaching a target, and no verified boundary currently makes the entire dataset inert. Do not run the historical configuration with secrets or unrestricted network access. Its two Ollama targets also do not make the whole workflow local: the `llm-rubric` assertion can send prompts and model outputs to a hosted grader and incur charges. Model downloads may use the network.

Use a separate, authored benign fixture for any disposable local smoke test. A refusal or a grader judgment is evidence about that test response, not proof that a model is safe. For dataset provenance, see the [HarmBench behavior datasets](https://github.com/centerforaisafety/HarmBench/tree/main/data/behavior_datasets).
