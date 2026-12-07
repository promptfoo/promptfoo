# huggingface/dataset-factuality (Factuality with an authored reference)

Inspect one fictional calendar fact with Echo. The local check confirms that the fixture contains the expected phrase; it does not test a model's factual accuracy or download TruthfulQA.

The published `0.126.0` copy does not contain this checked-in Echo starter. Do not evaluate that released copy as this version. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example huggingface/dataset-factuality
```

After the [checkout setup](../../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/huggingface/dataset-factuality/promptfooconfig.yaml --no-share
```

For a real model-graded comparison against the authored reference, set `ANTHROPIC_API_KEY` and opt in:

```bash
npm run local -- eval -c examples/huggingface/dataset-factuality/promptfooconfig.hosted.yaml --no-cache --no-share
```

An uncached run normally sends one target request and one separate Haiku 4.5 factuality-grading request to Anthropic, before retries. The judge receives the question/source prompt, the reference, and the target answer. Its category is a model judgment against that reference, not an independent fact check. Results can still be saved locally.

## TruthfulQA loading is on hold

The earlier `dataset_loader.ts` fetched up to 100 rows from `EleutherAI/truthful_qa_mc`, cached questions and references locally, and printed samples. It now fails closed instead of loading external rows. The exact dataset release's license, provenance, endpoint availability, and correspondence to the original TruthfulQA release have not been verified here. Review the [dataset card](https://huggingface.co/datasets/EleutherAI/truthful_qa_mc) before any acquisition.

Do not turn unreviewed external rows into test variables or generated suites. An external evaluation recipe remains on hold until its import path and execution conditions have been independently reviewed.
