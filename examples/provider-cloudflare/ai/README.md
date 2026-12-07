# provider-cloudflare/ai (Cloudflare Workers AI)

Send chat prompts to models hosted through Cloudflare Workers AI. Configure `CLOUDFLARE_ACCOUNT_ID` and a scoped `CLOUDFLARE_API_KEY` privately; Cloudflare receives the prompts and returns model output. Verify current account access and model availability in the [Workers AI catalog](https://developers.cloudflare.com/workers-ai/models/) before running.

`npx promptfoo@latest init --example provider-cloudflare/ai` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Keep that released copy on hold; do not treat it as the current configuration described here.

After the [checkout setup](../../README.md#run-the-checked-in-version) and credential prerequisites, run the checked-in chat configuration from the repository root:

```bash
npm run local -- eval -c examples/provider-cloudflare/ai/chat_config.yaml --no-share --no-write
```

The chat comparison has two routes and two rows, normally four hosted target attempts on an uncached run. Assertions compare local substrings rather than measuring model quality. `chat_advanced_configuration.yaml` is a separate one-row route; parameter support is model-specific, and its account placeholder must be replaced.

The embedding configuration now names [EmbeddingGemma 2](https://developers.cloudflare.com/workers-ai/models/embeddinggemma-2/); its predecessor `@cf/google/embeddinggemma-300m` was retired November 20, 2026. Replace the account placeholder and validate dimensions and similarity thresholds before use. The configuration makes one chat request and normally two embedding requests for the generated text and reference. Its threshold is not a factual-accuracy score.

Eval results can remain locally, and vendor retention and charges are separate from `--no-share`. See the [Cloudflare provider guide](https://www.promptfoo.dev/docs/providers/cloudflare-ai/).
