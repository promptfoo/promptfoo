# provider-hyperbolic (Historical Hyperbolic Configurations)

The bundled configurations are historical and are not a current live-service quickstart. They reference old chat model IDs and legacy image, audio, reasoning, and multimodal routes. The checked-in chat adapter still constructs requests for `api.hyperbolic.xyz`; a current Hyperbolic Flux credential must not be sent to that older origin on the assumption that the services are interchangeable.

## Inspect the historical configuration

Copy for inspection only:

```bash
npx promptfoo@latest init --example provider-hyperbolic
cd provider-hyperbolic
```

The command above retrieves the installed CLI version's example (falling back to `main`), not this checkout. Inspect the downloaded files before evaluation. For the checkout, see [Run the checked-in version](../README.md#run-the-checked-in-version).

Do not run the configurations or supply a production key until the adapter, destination, destination-specific key, model ID, account eligibility, and response format have been independently reconciled with the current vendor API. The existence of legacy image/audio configs does not establish present first-party support. A custom compatibility gateway would be a separate trusted recipient and needs its own explicit credential and tested protocol.
