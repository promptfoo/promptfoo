# huggingface/dataset (Hugging Face Dataset)

The default configuration now uses one authored synthetic Echo case and a local assertion. It does not download a Hugging Face dataset, call a hosted model, or establish permission to use an external dataset.

## Check the dataset fixture

The `0.126.0` copy retrieved by `npx promptfoo@latest init --example huggingface/dataset` loads external rows and selects a hosted OpenAI target rather than this synthetic row. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/huggingface/dataset/promptfooconfig.yaml --no-share --no-cache --no-write
```

Expect one graded row and no errors; local results and cache are separate from sharing. Hold external-row loading until the import path and the exact dataset revision, provenance, terms, and recipient have been independently approved.
