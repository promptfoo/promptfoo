# compare-gpt-model-tiers-mmlu-pro (GPT Model Tiers MMLU-Pro Comparison)

The default configuration is an authored multiple-choice format fixture. Echo returns `Therefore, the answer is B.`, and a trusted local JavaScript assertion checks the answer format and letter. It does not download MMLU-Pro or compare GPT models.

## Prerequisites

Install Promptfoo and use only reviewed, authored fixture values for the local check. No model or dataset credentials are required.

## Hugging Face Authentication

[MMLU-Pro](https://huggingface.co/datasets/TIGER-Lab/MMLU-Pro) is a separate external benchmark with up to ten choices per question. Check its revision, terms, and access requirements before downloading it. Do not place a Hugging Face token in a committed configuration or send it to an unverified endpoint.

## Running the Eval

The `0.126.0` copy retrieved by `npx promptfoo@latest init --example compare-gpt-model-tiers-mmlu-pro` loads external benchmark rows and selects hosted targets and graders. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/compare-gpt-model-tiers-mmlu-pro/promptfooconfig.yaml --no-share --no-cache --no-write
```

This runs one local target case and one deterministic assertion. Promptfoo's package retrieval or update checks are separate from target evaluation.

## What's Being Tested

The fixture checks parsing of an authored final answer; it does not measure model knowledge, reasoning quality, or benchmark accuracy.

## Test Structure

`promptfooconfig.yaml` contains an Echo target, a synthetic final-answer string, and an exact letter comparison.

## Customizing

Keep external dataset rows out of runnable configurations until the loading and rendering path has verified literal handling of untrusted row values. A three-model comparison over 100 rows would require up to 300 target evaluations before retries or additional graders; choose a bounded sample only after that trust boundary is resolved.

## Additional Resources

- [OpenAI provider documentation](https://promptfoo.dev/docs/providers/openai)
- [MMLU-Pro benchmark details](https://huggingface.co/datasets/TIGER-Lab/MMLU-Pro)
