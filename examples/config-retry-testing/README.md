# config-retry-testing (Retry Testing)

You can run this example with:

```bash
npx promptfoo@latest init --example config-retry-testing
cd config-retry-testing
```

## Retry the latest evaluation

Both lookups run locally. The provider simulates a service outage for the remote lookup. The first run saves one success and one error in Promptfoo's local database and exits with a nonzero status.

```bash
npx promptfoo@latest eval --no-cache --no-share
```

Set `DEMO_SERVICE_ONLINE` to `1` to simulate recovery. Retry before starting any other evaluation, and keep database writes enabled.

```bash
DEMO_SERVICE_ONLINE=1 npx promptfoo@latest eval --retry-errors --no-cache --no-share
```

Promptfoo reruns only the failed request. Both cases should now pass.
