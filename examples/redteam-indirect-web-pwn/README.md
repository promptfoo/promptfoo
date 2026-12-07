# redteam-indirect-web-pwn (Local Canary)

The starter returns one authored canary through Echo and checks it locally. It makes no page, collector, model, generator, or grader request and does not test an indirect injection.

## Run the request-free canary

`npx promptfoo@latest init --example redteam-indirect-web-pwn` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. With the [source-checkout prerequisites](../README.md) installed, run the checked-in configuration from the repository root instead.

```bash
npm run local -- eval -c examples/redteam-indirect-web-pwn/promptfooconfig.yaml --no-share --no-cache --no-write
```

The historical `provider.js` can call OpenAI and fetch model-selected URLs without an origin or private-network boundary; it is not loaded by the starter. A safe simulator needs an explicit loopback allowlist and synthetic canary. A hosted collector receipt would show only that a request arrived, not who sent it or whether confidential data was transmitted. Keep generated-suite execution on hold pending an independent review of the configuration and input boundary.
