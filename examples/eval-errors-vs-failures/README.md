# eval-errors-vs-failures (Distinguish errors from failed assertions)

The local provider returns a scripted response unless a prompt contains `!ERROR!`, when it throws a fixed error. Three authored cases produce one passing assertion, one provider error, and one failed assertion. No model is called.

## Compare errors and failed assertions

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example eval-errors-vs-failures
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/eval-errors-vs-failures/promptfooconfig.yaml --no-share
```
