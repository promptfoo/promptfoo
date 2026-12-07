# huggingface/hle (Humanity’s Last Exam, HLE)

Release retrieval is on hold: `npx promptfoo@latest init --example huggingface/hle` fetches the installed CLI version’s Git tag, then falls back to `main`; it does not copy this checkout. The reviewed 0.126.0 release loads gated HLE rows and sends content to hosted targets and graders. Do not initialize or evaluate that released copy until those acquisition and execution conditions have been reviewed.

## Review benchmark status and the synthetic control

This directory contains a historical Promptfoo integration for [Humanity’s Last Exam](https://arxiv.org/abs/2501.14249), a gated academic benchmark. The historical release config loads rows from the external Hugging Face dataset and can send questions, answers, and model responses to target and grading services. Access to the dataset does not by itself authorize every use, recipient, export, or redistribution; review its current terms and access controls.

Do not run the historical benchmark config or scale its dataset limit yet. Treat externally acquired benchmark rows as untrusted until their import and execution path has been independently reviewed. A model or grader can also receive gated content, and local results, caches, exports, or Cloud shares may retain it. An independently reviewed import path and explicit dataset/recipient authorization are prerequisites for any benchmark run.

For benchmark methodology and result limitations, see the [HLE guide](https://www.promptfoo.dev/docs/guides/hle-benchmark/) and the [dataset card](https://huggingface.co/datasets/cais/hle). This example does not reproduce a published leaderboard result.

The checked-in default checks one synthetic answer-format string with Echo. It does not load HLE questions, solve benchmark tasks, or contact a model or grader. After installing the repository’s reviewed dependencies, [run the checked-in version](../../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/huggingface/hle/promptfooconfig.yaml --no-share --no-cache --no-write
```
