# provider-runaiapi (RunAIAPI)

Compare Claude, GPT, and DeepSeek models side by side through [RunAIAPI](https://runaiapi.com) using Promptfoo's OpenAI-compatible provider.

## Usage

```bash
npx promptfoo@latest init --example provider-runaiapi
cd provider-runaiapi
```

Create an API key from the [RunAIAPI dashboard](https://runaiapi.com/dashboard) and export `RUNAIAPI_API_KEY`:

```bash
export RUNAIAPI_API_KEY=your_api_key_here
npx promptfoo@latest eval
```

For current model IDs and per-token pricing, see the [RunAIAPI pricing page](https://runaiapi.com/pricing), [`https://runaiapi.com/pricing.json`](https://runaiapi.com/pricing.json), or the [provider guide](https://www.promptfoo.dev/docs/providers/runaiapi/).
