# provider-sidehop (Sidehop)

Compare a stock model with its uncensored version on security questions, using Sidehop's OpenAI-compatible API:

```bash
npx promptfoo@latest init --example provider-sidehop
cd provider-sidehop
```

## Setup

Create an API key in your [Sidehop](https://sidehop.com) account and set it in your shell:

```bash
export SIDEHOP_API_KEY=your-key-here
```

## Run

```bash
npx promptfoo@latest eval --no-cache
```

See the [Sidehop documentation](https://www.promptfoo.dev/docs/providers/sidehop/) for reasoning settings and red team use.
