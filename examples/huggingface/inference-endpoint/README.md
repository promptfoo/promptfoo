# huggingface/inference-endpoint (Inference Endpoint Archive Canary)

Run one authored Echo check locally. It verifies the example can load without contacting a Hugging Face endpoint, loading a dataset, or reading an API token. It does not test inference or endpoint authentication.

## Inspect the endpoint fixture

The `0.126.0` copy retrieved by `npx promptfoo@latest init --example huggingface/inference-endpoint` selects a hosted target rather than the local endpoint-shaped canary. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/huggingface/inference-endpoint/promptfooconfig.yaml --no-share --no-cache --no-write
```

The former deployment is not a trusted current destination. Do not restore it or provide a Hugging Face token until you have independently verified the endpoint owner, token scope, redirect behavior, and provider credential routing. A real hosted endpoint receives submitted prompts and may retain them under its own policy.
