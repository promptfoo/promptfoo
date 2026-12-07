# provider-openclaw (OpenClaw Gateway Example)

The two authored questions use the default OpenClaw provider, which can discover gateway URL and authentication from local OpenClaw configuration or overrides. That gateway may be local or remote and can route requests to a model or agent with its own tools and credentials. The bundled config is not a no-network mock.

## Inspect gateway configuration

```bash
npx promptfoo@latest init --example provider-openclaw
cd provider-openclaw
```

The command above retrieves the installed CLI version's example (falling back to `main`), not this checkout. Inspect the downloaded files before evaluation. For the checkout, see [Run the checked-in version](../README.md#run-the-checked-in-version).

Do not globally install, onboard, or launch a real agent just to evaluate this example. First inspect the resolved gateway origin, bearer/device credential sources, enabled model, tool permissions, network access, and persistent state. Use a disposable loopback-only mock with synthetic data and dummy auth for an initial wiring check; loopback is a destination choice, not a sandbox. A separately reviewed real run plans two logical gateway calls and may trigger additional upstream activity. Disable sharing when intended and review local result, gateway, model, and device-state retention separately.
