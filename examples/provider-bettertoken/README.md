# provider-bettertoken (BetterToken Provider)

This example demonstrates running Promptfoo evaluations through [BetterToken](https://bettertoken.ai/en/), a paid multi-model AI API gateway exposing an OpenAI-compatible endpoint (`https://bettertoken.ai/v1`).

You can run this example with:

```bash
npx promptfoo@latest init --example provider-bettertoken
cd provider-bettertoken
```

## Setup

1. Create an account, fund a prepaid balance (or select an optional monthly plan; no free tier), and generate an API key at [bettertoken.ai](https://bettertoken.ai/en/).

2. Export your API key:

   ```bash
   export BETTERTOKEN_API_KEY=your_api_key_here
   ```

3. Run the evaluation:

   ```bash
   npx promptfoo@latest eval
   ```

## Customizing models

Replace `gpt-4o-mini` in `promptfooconfig.yaml` with any active model ID returned by `GET https://bettertoken.ai/v1/models` or listed in the [BetterToken documentation](https://docs.bettertoken.ai/).
