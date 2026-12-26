# config-retry-testing (Retry Testing)

You can run this example with:

```bash
npx promptfoo@latest init --example config-retry-testing
cd config-retry-testing
```

## Retry the latest evaluation

Each call has a 50% chance of throwing a simulated error, including on retry. Run the ten cases, then retry errors from the latest saved run.

```bash
npx promptfoo@latest eval --no-cache
npx promptfoo@latest eval --retry-errors --no-cache
```

A run with errors exits with a nonzero status. Retry before starting any other evaluation, and keep database writes enabled. The configuration also exports a JSON report.
