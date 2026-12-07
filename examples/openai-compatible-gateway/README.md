# openai-compatible-gateway (OpenAI-compatible Chat Gateway)

The config describes one chat request to a placeholder gateway URL and model ID. Set an explicitly trusted gateway origin and a destination-specific `GATEWAY_API_KEY`; `apiKeyEnvar` selects that name rather than falling back to `OPENAI_API_KEY`. Never send a first-party key to an unreviewed gateway or assume an OpenAI-shaped payload establishes protocol compatibility.

## Configure the trusted gateway

```bash
npx promptfoo@latest init --example openai-compatible-gateway
cd openai-compatible-gateway
```

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. The command above retrieves release files (with a `main` fallback), not this checkout. Both copies remain on hold for evaluation until the placeholder origin and model are replaced and the destination is approved. See [Run the checked-in version](../README.md#run-the-checked-in-version).

Before running, replace the placeholder `apiBaseUrl` and model ID, verify the gateway's redirect policy, TLS, upstream recipient, supported parameters, logging, retention, and billing, and set the destination-specific `GATEWAY_API_KEY` securely in your environment. Authorize the one gateway request, then run the checked-in config from the repository root:

```bash
npm run local -- eval -c examples/openai-compatible-gateway/promptfooconfig.yaml --no-share --no-cache --no-write
```

The gateway receives the prompt and bearer token; an upstream model may receive the prompt too. The local contains assertion checks only the text `Paris`, not routing or factual reliability. The flags disable Promptfoo sharing, caching, and writes to the eval database for this run; they do not change gateway or upstream retention.
