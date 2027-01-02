# provider-therouter (TheRouter Provider)

This example shows how to evaluate prompts across multiple LLM providers through [TheRouter](https://therouter.ai/) using a single OpenAI-compatible key and optional fallback chains.

Initialize this example with:

```bash
npx promptfoo@latest init --example provider-therouter
cd provider-therouter
```

## Setup

1. Create an API key in [TheRouter](https://therouter.ai/).
2. Export your key:

   ```bash
   export THEROUTER_API_KEY=your_api_key_here
   ```

3. Run the evaluation:

   ```bash
   npx promptfoo@latest eval
   ```

## What this example demonstrates

- Calling multiple upstream models (`deepseek/deepseek-v4-flash`, `anthropic/claude-sonnet-4.5`) through one `THEROUTER_API_KEY`.
- Configuring an ordered `models` fallback chain on a primary model target.

See [therouter.ai/models](https://therouter.ai/models/) for supported model IDs and the [TheRouter provider documentation](https://www.promptfoo.dev/docs/providers/therouter) for APAC edge routing (`region: apac`) and provider selection (`order`, `only`, `ignore`, `allow_fallbacks`).
