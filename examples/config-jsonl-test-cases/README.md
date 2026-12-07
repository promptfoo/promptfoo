# config-jsonl-test-cases (Load cases from JSONL)

Read two authored test records from `cases.jsonl`, one JSON object per line. Echo returns each rendered translation prompt, and the local equality assertions check the rendered text rather than translation quality.

## Run the JSONL fixture

The released or fallback copy is not this checkout. Inspect it separately before evaluation; the checked-in fixture is the version described here. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example config-jsonl-test-cases
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/config-jsonl-test-cases/promptfooconfig.yaml --no-share
```

Treat external JSONL as untrusted and review its import path before evaluation.
