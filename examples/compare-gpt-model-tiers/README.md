# compare-gpt-model-tiers (Comparing GPT Model Tiers)

You can run this example with:

```bash
npx promptfoo@latest init --example compare-gpt-model-tiers
cd compare-gpt-model-tiers
```

## Usage

Set your OPENAI_API_KEY environment variable, then run `npx promptfoo@latest eval`.

This example compares `gpt-6.2-sol`, `gpt-6.1-terra`, and `gpt-6-luna` on the same prompts so you can compare quality, latency, and cost across model tiers.

Note: this example uses a [latency assertion](https://www.promptfoo.dev/docs/configuration/expected-outputs/deterministic/#latency), so use `--no-cache` to get accurate timing results.
