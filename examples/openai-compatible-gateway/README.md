# openai-compatible-gateway (OpenAI-Compatible Multi-Model Gateway)

Point Promptfoo's built-in OpenAI provider at any OpenAI-compatible Chat Completions endpoint — a self-hosted server (vLLM, llamafile) or a hosted multi-model gateway (LiteLLM, OpenRouter, etc.). Change `apiBaseUrl` and the model ID; everything else works the same way.

## Setup

1. Initialize the example and enter its directory:

   ```bash
   npx promptfoo@latest init --example openai-compatible-gateway
   cd openai-compatible-gateway
   ```

2. Create an API key with your gateway or endpoint provider, then export it under a gateway-specific env var, so a real `OPENAI_API_KEY` is never sent to the gateway:

   ```bash
   export GATEWAY_API_KEY=your_gateway_api_key
   ```

   `apiKeyEnvar` reads only the named variable; it does not fall back to `OPENAI_API_KEY`. For an endpoint that needs no credential, drop `apiKeyEnvar` and set `apiKeyRequired: false` and `useDefaultApiKey: false` instead.

3. In `promptfooconfig.yaml`, set `apiBaseUrl` to your endpoint's base URL, set `apiKeyEnvar: GATEWAY_API_KEY`, and replace `your-model-id` with an exact model ID your endpoint serves (`GET <apiBaseUrl>/models`).

4. Run the configured example:

   ```bash
   npx promptfoo@latest eval
   ```

## Self-hosted Inkling Small and Muse Glimmer

Use the vLLM recipes for [Inkling Small](https://recipes.vllm.ai/thinkingmachines/Inkling-Small) and [Muse Glimmer 30B](https://recipes.vllm.ai/meta-models/Muse-Glimmer-30B) to choose a checkpoint and launch flags for your hardware. Bind to `127.0.0.1` and use port 8000 for Inkling or 8001 for Glimmer. Keep the recipes' reasoning parsers so `showThinking: false` grades the final answer.

Check each server's `/v1/models` response. The name after `openai:chat:` must match the served ID, including any quantization suffix such as `thinkingmachines/Inkling-Small-NVFP4`. The local config assumes unauthenticated servers and disables the default OpenAI key. For a protected server, replace the two key settings with `apiKeyEnvar: VLLM_API_KEY` and set that variable.

Run the eval for a single server or omit the filter to compare both.

```bash
npx promptfoo@latest eval -c promptfooconfig.vllm.yaml --filter-providers Inkling
npx promptfoo@latest eval -c promptfooconfig.vllm.yaml --filter-providers Glimmer
```

## Hosted Inkling 2 Small and Mini

Follow the [Tinker Serving quickstart](https://tinker-docs.thinkingmachines.ai/tinker/serving/quickstart/) to set up access and export `TINKER_API_KEY`. This config sends the prompt to both base models using their full [serving IDs](https://tinker-docs.thinkingmachines.ai/tinker/models/models_and_pricing/#serving-beta), including the `:peft:262144:serving` suffix. Both calls are billable.

```bash
npx promptfoo@latest eval -c promptfooconfig.tinker.yaml
```

## What this example covers

- Using `openai:chat:<model>` against a custom OpenAI-compatible `apiBaseUrl`
- Account-scoped model IDs (many gateways have no static public catalog)
- Separating the gateway key via `apiKeyEnvar` (instead of reusing `OPENAI_API_KEY`)

## Notes

- Uses the OpenAI Chat Completions API shape only.

See the [connection settings](https://www.promptfoo.dev/docs/providers/openai/#connection-settings) section of the OpenAI provider documentation for the full list of base URL and credential options.
