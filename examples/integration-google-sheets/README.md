# integration-google-sheets (Google Sheets Import Archive Canary)

Run one authored Echo check without contacting Google Sheets, opening an external spreadsheet, or calling a model. This is a setup canary; it does not exercise the Sheets integration.

## Check the Sheets import fixture

The `0.126.0` copy retrieved by `npx promptfoo@latest init --example integration-google-sheets` selects a hosted route and external-sheet workflow rather than the Echo canary. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/integration-google-sheets/promptfooconfig.yaml --no-share --no-cache --no-write
```

External sheet execution remains held until imported contents and their destinations have been reviewed. A future authorized import would contact Google for sheet contents; sending rows to a hosted model or exporting results to Sheets would introduce separate recipients and retention decisions. Private reads and authenticated writes require scoped Google credentials; standard npm installs include the Sheets client, while installs that omit optional dependencies must add it separately.
