---
sidebar_label: SpicyAPI
description: "Access SpicyAPI's OpenAI-compatible LLM API to evaluate models from DeepSeek, OpenAI, Anthropic, Google, Qwen, and more through promptfoo"
---

# SpicyAPI

[SpicyAPI](https://spicyapi.ai/) is a unified pay-as-you-go AI API gateway providing access to 200+ chat, image, video, and audio models through one API key and balance. Its chat completions API is OpenAI-compatible, so it integrates with promptfoo using the same request shape as the OpenAI chat provider.

## Setup

1. Create an API key (prefix `sk-spicy-`) in the [SpicyAPI console](https://spicyapi.ai/console/keys).
2. Set the `SPICY_API_KEY` environment variable:

```sh
export SPICY_API_KEY=sk-spicy-your-api-key
```

You can also pass `apiKey` directly in the provider config or select another variable with `apiKeyEnvar`, though using an environment variable is recommended.

## Basic Configuration

SpicyAPI chat model IDs end in `/chat` (live discovery is available via `GET https://api.spicyapi.ai/v1/models`). See the [SpicyAPI OpenAI migration guide](https://docs.spicyapi.ai/docs/migrate-from-openai) and [model catalog](https://spicyapi.ai/models) for current model IDs.

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
providers:
  - id: spicyapi:deepseek/v4.1-flash/chat
    config:
      temperature: 0.7
      max_tokens: 500

prompts:
  - 'Answer clearly and concisely: {{question}}'

tests:
  - vars:
      question: 'What is the capital of France?'
    assert:
      - type: contains
        value: 'Paris'
```

The default `apiBaseUrl` is `https://api.spicyapi.ai/v1`; promptfoo appends `/chat/completions` when sending chat requests. SpicyAPI's asynchronous image, video, and audio workflows use dedicated task endpoints; the `spicyapi:` provider implements the OpenAI-compatible chat API.

## Configuration Options

The provider accepts the shared OpenAI chat options below. Check your selected SpicyAPI model's reference for supported parameters and features:

- `temperature`
- `max_tokens`
- `top_p`
- `presence_penalty`
- `frequency_penalty`
- `stop`
- `response_format`
- `tools`
- `tool_choice`

For the full shared option set, see the [OpenAI provider documentation](/docs/providers/openai/).
