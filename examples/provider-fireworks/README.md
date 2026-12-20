# provider-fireworks (Fireworks AI)

You can run this example with:

```bash
npx promptfoo@latest init --example provider-fireworks
cd provider-fireworks
```

## Usage

Set your `FIREWORKS_API_KEY` environment variable. You can get a key from [fireworks.ai](https://fireworks.ai), sign in, open **Settings -> API Keys**, and create one.

Then run:

```bash
promptfoo eval
```

View the results with `promptfoo view`.

## What this shows

- Three Fireworks **serverless** chat models (`glm-5p3-flash`, `deepseek-v4p1-flash-1214`, `kimi-k3`) compared on a summarisation task. The output budget includes reasoning tokens and the answer. DeepSeek and Kimi use the [published model rates](https://docs.fireworks.ai/serverless/pricing) for cost estimates.
- A `similar` assertion graded by a Fireworks **embedding** model via the `fireworks:embedding:` prefix.

Models rotate in and out of the serverless tier — if a model 404s, pick a current one from the [serverless catalogue](https://fireworks.ai/models?deployment=serverless).
