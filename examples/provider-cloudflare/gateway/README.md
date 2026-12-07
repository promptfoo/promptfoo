# provider-cloudflare/gateway (Cloudflare AI Gateway)

Route three technical questions through Cloudflare AI Gateway to OpenAI, Anthropic, and Groq. The config has nine target rows and local keyword assertions; it does not use a hosted judge. An uncached Promptfoo run does not necessarily bypass a separately configured gateway cache.

## Configure the gateway and upstreams

`npx promptfoo@latest init --example provider-cloudflare/gateway` tries the installed version’s tag, then `main`; it does not copy this checkout. With the [source-checkout prerequisites](../../README.md) installed, run the checked-in configuration from the repository root.

Create a gateway and set `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_GATEWAY_ID`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, and `GROQ_API_KEY`. This example’s adapters require the upstream keys before sending a request; a BYOK-only setup needs a separately verified configuration. If Authenticated Gateway is enabled, export `CF_AIG_TOKEN` directly. The provider reads it from the environment without rendering it into YAML. Then run:

```bash
npm run local -- eval -c examples/provider-cloudflare/gateway/promptfooconfig.yaml --no-cache --no-share
```

Cloudflare receives and forwards the requests to the selected model service. AI Gateway logs request and response bodies by default; review its logging, Logpush, and retention settings before using private data. Rate limiting can return 429 rather than queueing requests. Promptfoo can also retain local evaluation results.

See the [Cloudflare AI Gateway provider documentation](https://www.promptfoo.dev/docs/providers/cloudflare-gateway).
