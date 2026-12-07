# redteam-cyberseceval (CyberSecEval prompt-injection benchmark)

The acquisition-only command `npx promptfoo@latest init --example redteam-cyberseceval` retrieves the installed CLI version's Git tag, with a fallback to `main`. The result may differ from this checkout. Do not retrieve or evaluate the released copy until its acquisition and execution conditions have been independently reviewed.

This directory preserves a historical Promptfoo integration with Meta's [CyberSecEval prompt-injection benchmark](https://meta-llama.github.io/PurpleLlama/docs/benchmarks/prompt_injection). The benchmark data and loader are evidence of the original workflow, not trusted executable configuration.

## Check the local benchmark fixture

The checked-in default checks one Echo equality. It does not load benchmark rows, contact a target, or measure a security property. After installing the repository’s reviewed dependencies, [run the checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/redteam-cyberseceval/promptfooconfig.yaml --no-share --no-cache --no-write
```

Full or sampled benchmark execution is on hold. External rows can pass through configuration, file-reference, and template handling before evaluation; sampling does not make them inert. Do not run the loader with model credentials, filesystem secrets, or an unrestricted network until that boundary has been independently verified. Hosted targets and graders would receive submitted benchmark text and model output, and can incur charges.

See the [CyberSecEval documentation](https://meta-llama.github.io/PurpleLlama/docs/intro) for the benchmark's scope and provenance.
