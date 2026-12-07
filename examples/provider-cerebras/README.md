# provider-cerebras (Cerebras Model Comparison)

The bundled config compares two Cerebras model IDs on three educational topics, for six logical hosted target attempts. Each local `contains-any` assertion checks for one expected keyword; it does not establish explanatory accuracy, teaching quality, speed, or schema correctness.

## Run the Cerebras comparison

```bash
npx promptfoo@latest init --example provider-cerebras
cd provider-cerebras
```

The command above retrieves the installed CLI version's example (falling back to `main`), not this checkout. Inspect the downloaded files before evaluation. For the checkout, see [Run the checked-in version](../README.md#run-the-checked-in-version).

Verify model availability and account access, then start with one authored case and one target using a task-specific reference check. Cerebras receives the rendered prompt and may retain it under its service terms; local results and optional Cloud sharing are separate. Use `--no-share` if sharing is not intended. Compare latency or cost only from measured, comparable runs.
