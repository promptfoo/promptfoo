# provider-abliteratedai (AbliteratedAI)

Run a small eval against AbliteratedAI's OpenAI-compatible Chat Completions API:

```bash
npx promptfoo@latest init --example provider-abliteratedai
cd provider-abliteratedai
```

## Setup

Create a personal API key in [AbliteratedAI](https://abliteratedai.io/) and set it in your shell:

```bash
export ABLITERATEDAI_API_KEY=your-key-here
```

The example uses `deepseek-v4.1-flash-abliterated` with `reasoning_effort: none`
to turn off thinking. Remove that setting to use the model's default reasoning,
or switch to another [public model ID](https://abliteratedai.io/models).

## Run

```bash
npx promptfoo@latest eval --no-cache
```

See the [AbliteratedAI provider documentation](https://www.promptfoo.dev/docs/providers/abliteratedai/)
for setup, model IDs, and reasoning settings.
