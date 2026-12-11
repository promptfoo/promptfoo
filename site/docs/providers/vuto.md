---
title: Vuto Provider
sidebar_label: Vuto
description: 'Evaluate uncensored Vuto 2 models (524k context, vision, tool calling, reasoning_effort) with Promptfoo.'
sidebar_position: 112
---

# Vuto

The `vuto:` provider connects Promptfoo to [Vuto's](https://vuto.ai/developers) OpenAI-compatible API (`https://vuto.ai/v2`).

## Setup

1. Create an API key at [vuto.ai/developers](https://vuto.ai/developers).
2. Export it in your shell:

   ```sh
   export VUTO_API_KEY=your-key-here
   ```

## Environment Variables

| Variable            | Description                                                                               |
| ------------------- | ----------------------------------------------------------------------------------------- |
| `VUTO_API_KEY`      | API key sent as the bearer token. Required unless `apiKey` is set in the provider config. |
| `VUTO_API_BASE_URL` | Override for the API base URL. Defaults to `https://vuto.ai/v2`.                          |

Provider config values take precedence over environment variables.

## Models

| Model ID | Input        | Context window | Max output    |
| -------- | ------------ | -------------- | ------------- |
| `vuto-2` | Text, images | 524,288 tokens | 16,384 tokens |

See [vuto.ai/pricing](https://vuto.ai/pricing) and [vuto.ai/.well-known/openapi.json](https://vuto.ai/.well-known/openapi.json) for current pricing and API details.

## Basic Configuration

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - '{{question}}'

providers:
  - id: vuto:vuto-2
    config:
      reasoning_effort: low
      temperature: 0.2
      max_tokens: 4096

tests:
  - vars:
      question: 'Summarize OWASP Top 10 injection mitigations in 3 bullet points.'
```

## Configuration Options

All standard [OpenAI chat configuration options](./openai.md) are supported, including:

- `reasoning_effort`: `'none'`, `'low'`, `'medium'`, or `'high'`.
- `temperature`, `top_p`, `max_tokens`, `response_format` (`json_schema`), `tools`, and `tool_choice`.
- `showThinking`: set to `true` to include reasoning content in output (defaults to `false`).
