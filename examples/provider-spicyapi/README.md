# provider-spicyapi (SpicyAPI Example)

This directory contains an example configuration for using [SpicyAPI](https://spicyapi.ai/) with promptfoo.

The example uses `deepseek/v4.1-flash/chat` from SpicyAPI's OpenAI-compatible chat catalog. Choose other chat models using the exact `/chat` IDs listed at `GET https://api.spicyapi.ai/v1/models` or in the [SpicyAPI model catalog](https://spicyapi.ai/models).

## Prerequisites

1. Create a SpicyAPI key from the [SpicyAPI console](https://spicyapi.ai/console/keys).
2. Set the environment variable:

   ```bash
   export SPICY_API_KEY=sk-spicy-your-api-key
   ```

## Quick Start

```bash
npx promptfoo@latest init --example provider-spicyapi
cd provider-spicyapi
npx promptfoo eval -c promptfooconfig.yaml
```

## Example Config

The included `promptfooconfig.yaml` demonstrates:

- SpicyAPI chat requests with generation parameters
- Deterministic assertions on the responses

## Provider Syntax

```yaml
providers:
  - id: spicyapi:deepseek/v4.1-flash/chat
```

## Custom Gateway Example

```yaml
providers:
  - id: spicyapi:deepseek/v4.1-flash/chat
    config:
      apiBaseUrl: https://proxy.example.com/spicyapi/v1
      apiKeyEnvar: MY_SPICY_TOKEN
```

## Resources

- [SpicyAPI Provider Docs](https://www.promptfoo.dev/docs/providers/spicyapi/)
- [SpicyAPI OpenAI Migration Guide](https://docs.spicyapi.ai/docs/migrate-from-openai)
- [Promptfoo Docs](https://www.promptfoo.dev/docs/)
