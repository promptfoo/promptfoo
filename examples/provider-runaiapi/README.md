# provider-runaiapi (RunAIAPI)

Compare Claude and DeepSeek models side by side through [RunAIAPI](https://runaiapi.com) using Promptfoo's OpenAI-compatible provider.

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

See the [provider guide](https://www.promptfoo.dev/docs/providers/runaiapi/) for a GPT example and the [RunAIAPI documentation](https://runaiapi.com/docs) for available models.
