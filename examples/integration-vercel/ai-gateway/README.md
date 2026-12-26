# integration-vercel/ai-gateway (Vercel AI Gateway Example)

This example demonstrates how to use [Vercel AI Gateway](https://vercel.com/docs/ai-gateway) to access multiple AI providers through a unified API.

## Prerequisites

1. A Vercel account with AI Gateway enabled
2. Your Vercel AI Gateway API key

## Setup

Set the required environment variable:

```bash
export VERCEL_AI_GATEWAY_API_KEY=your_api_key
```

## Running the Example

```bash
npx promptfoo@latest init --example integration-vercel/ai-gateway
cd integration-vercel/ai-gateway
npm install promptfoo "ai@^6.0.286"
npx promptfoo eval
```

Or, from a project where Promptfoo and the optional `ai` package are installed together, run directly:

```bash
npx promptfoo eval -c examples/integration-vercel/ai-gateway/promptfooconfig.yaml
```

## What This Example Does

The configuration compares responses from three different providers, all accessed through Vercel AI Gateway:

- **OpenAI** (gpt-6-luna)
- **Anthropic** (claude-haiku-4.5)
- **Google** (gemini-3.5-flash-lite)

Each provider answers questions about technical topics. Assertions verify that responses contain relevant keywords and finish naturally rather than hitting the token limit. Increase `maxTokens` if a model needs more tokens to finish.

## Documentation

See the [Vercel AI Gateway provider documentation](https://www.promptfoo.dev/docs/providers/vercel) for more details.
