# provider-kie (Kie AI Example)

This directory contains a runnable example configuration for evaluating models hosted on [Kie AI](https://kie.ai/) across its native OpenAI Responses and Anthropic Messages endpoints.

## Prerequisites

1. Create a Kie AI API key at [kie.ai/api-key](https://kie.ai/api-key).
2. Export `KIE_API_KEY` in your shell:

```sh
export KIE_API_KEY=your_api_key_here
```

## Quick Start

Initialize from this example or run it directly from the repository:

```sh
npx promptfoo@latest init --example provider-kie
cd provider-kie
npx promptfoo@latest eval
```

View results in the browser:

```sh
npx promptfoo@latest view
```

## Choosing Model IDs

Query the live model listings for your account to confirm active model slugs:

```sh
curl -s -H "Authorization: Bearer $KIE_API_KEY" https://api.kie.ai/openai/v1/models
curl -s -H "Authorization: Bearer $KIE_API_KEY" https://api.kie.ai/anthropic/v1/models
curl -s -H "Authorization: Bearer $KIE_API_KEY" https://api.kie.ai/xai/v1/models
```

## Resources

- [Kie AI Provider Docs](https://www.promptfoo.dev/docs/providers/kie/)
- [Kie AI Documentation](https://docs.kie.ai/)
