# provider-orcarouter (OrcaRouter Geography Demo)

The config compares an explicit model route with `orcarouter/auto` on three geography questions. It can make six logical gateway target attempts. OrcaRouter and whichever upstream model it selects receive the prompt; `auto` does not guarantee a fixed provider, price, quality, or reproducible comparison. Check that the explicit historical model ID is still available.

## Compare explicit and automatic routes

```bash
npx promptfoo@latest init --example provider-orcarouter
cd provider-orcarouter
```

The command above retrieves the installed CLI version's example (falling back to `main`), not this checkout. Inspect the downloaded files before evaluation. For the checkout, see [Run the checked-in version](../README.md#run-the-checked-in-version).

Start with one approved route and one synthetic question. The local case-insensitive substring checks are narrow answer checks, not a source-trust or general-knowledge benchmark. Review routing, destination-specific credentials, billing, provider retention, and local result storage before use; disable Cloud sharing if intended.
