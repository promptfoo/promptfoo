# config-retry-testing (Retry simulated provider errors)

Run ten cases against a local provider that independently throws an error about half the time. The topic names do not determine whether a case succeeds. Then retry the error rows from the latest saved evaluation:

## Run and retry the simulated errors

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example config-retry-testing
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/config-retry-testing/promptfooconfig.yaml --no-share
npm run local -- eval --retry-errors --no-share
```

Retries can fail again. The config also writes `./retry-test-results-offline.json` locally.
