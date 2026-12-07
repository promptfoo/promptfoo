# provider-litellm (LiteLLM Provider)

Send one authored question through an authenticated loopback LiteLLM proxy to OpenAI GPT-6 Luna, then check exact equality with `Paris`. The successful uncached run makes one paid OpenAI target request and no judge or embedding request. The proxy and OpenAI receive the question and response.

## Configure the loopback proxy

`npx promptfoo@latest init --example provider-litellm` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not start that released helper as the authenticated proxy described here. Use the [source checkout](../README.md#run-the-checked-in-version).

Pin and review a compatible LiteLLM proxy release before installation. In the proxy shell, provide `OPENAI_API_KEY` and a strong destination-specific `LITELLM_MASTER_KEY` through an approved secret mechanism. Then start the helper:

```bash
cd examples/provider-litellm
./start-proxy.sh
```

The script selects `127.0.0.1:4000`; the proxy config uses the master key for client authentication. In a separate shell at the repository root, provide `LITELLM_API_KEY` with that same local proxy credential, then run:

```bash
npm run local -- eval -c examples/provider-litellm/promptfooconfig.yaml --no-share --no-write
```

The bind and auth configuration were checked statically; the proxy authentication was not exercised in this audit. Verify rejection of missing or wrong keys before supplying private inputs. Proxy logs, caches, upstream retention, and inherited process environment need separate review. Optional Claude, Gemini 3.8 Flash, and embedding routes in `litellm_config.yaml` are not used by the starter; provide only credentials needed by a route you intentionally enable.
