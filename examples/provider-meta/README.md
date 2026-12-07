# provider-meta (Meta Model API)

You can run this example with:

```bash
npx promptfoo@latest init --example provider-meta
cd provider-meta
```

## Usage

Set your `MODEL_API_KEY` environment variable — Meta's official variable, the same one its SDKs use. You can create a key from the API keys tab on the [Meta Model API dashboard](https://dev.meta.ai/).

Then run:

```bash
npx promptfoo@latest eval --no-share
```

View the results with `npx promptfoo@latest view`.

## What this shows

- `muse-spark-1.3` — Meta's Muse Spark multimodal reasoning model — evaluated at two `reasoning_effort` levels (`minimal` vs `high`) on a short summarisation task, so you can compare answer quality, latency, and cost.
- Cost is an estimate when provider pricing and token usage are available; check current Meta pricing and invoice details separately.
- Plain `icontains` / `icontains-any` assertions, so the example runs with nothing but a `MODEL_API_KEY`.

The two configurations and two cases make four Meta target requests; Meta receives the authored summary inputs and settings, and local results may retain them. `meta:<model>` targets Meta's Responses API by default. Enabling web search separately can introduce hosted search processing and additional calls or data transfers. See the [provider docs](https://www.promptfoo.dev/docs/providers/meta/) for the chat completions (`meta:chat:`) and Anthropic-compatible (`meta:messages:`) surfaces.
