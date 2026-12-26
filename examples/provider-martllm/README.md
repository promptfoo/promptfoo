# provider-martllm (MartLLM)

Compare two MartLLM chat models on one API key, using promptfoo's OpenAI-compatible provider.

## Usage

```bash
npx promptfoo@latest init --example provider-martllm
cd provider-martllm
```

Create a key at [martllm.com](https://martllm.com/signup?ref=agent:promptfoo&next=/dashboard/keys) and set `MARTLLM_API_KEY` in your environment. Then run:

```bash
npx promptfoo@latest eval
```

Both models use `max_tokens: 4096`. Reasoning tokens count toward the limit; increase it if a model runs out before answering.

For current model IDs, see `GET https://api.martllm.com/v1/models` or the [MartLLM catalog](https://martllm.com/models?ref=agent:promptfoo). See the [provider guide](https://www.promptfoo.dev/docs/providers/martllm/) for configuration details.
