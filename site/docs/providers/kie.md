---
sidebar_label: Kie AI
description: 'Evaluate OpenAI Responses, Anthropic Messages, and xAI Grok models through Kie AI native wire-protocol endpoints in promptfoo'
---

# Kie AI

[Kie AI](https://kie.ai/) is a unified AI API gateway that serves frontier language and reasoning models over their native vendor wire protocols (OpenAI Responses, Anthropic Messages, and OpenAI Chat Completions) under a single Bearer API key (`KIE_API_KEY`).

Because Kie AI routes each model family to its native protocol surface and requires `Authorization: Bearer` authentication across all endpoints (including Anthropic Messages), the `kie:` provider automatically dispatches models to the matching transport and isolates credentials from ambient `OPENAI_*` and `ANTHROPIC_*` environment variables.

## Setup

1. Create an API key in the [Kie AI dashboard](https://kie.ai/api-key).
2. Export the `KIE_API_KEY` environment variable:

```sh
export KIE_API_KEY=your_api_key_here
```

You can also set `apiKey` or `apiKeyEnvar` in a provider's `config` block.

## Provider Formats and Protocol Routing

You can specify either a shorthand `kie:<model>` identifier (auto-routed by model prefix) or an explicit protocol subtype:

| Provider Syntax                          | Wire Protocol                                      | Default Base URL               | Example                 |
| ---------------------------------------- | -------------------------------------------------- | ------------------------------ | ----------------------- |
| `kie:responses:<model>` or `kie:gpt-*`   | OpenAI Responses (`POST /responses`)               | `https://api.kie.ai/openai/v1` | `kie:gpt-5.4`           |
| `kie:messages:<model>` or `kie:claude-*` | Anthropic Messages (`POST /v1/messages`)           | `https://api.kie.ai/anthropic` | `kie:claude-sonnet-4-6` |
| `kie:xai:<model>` or `kie:grok-*`        | OpenAI Responses (`POST /responses`)               | `https://api.kie.ai/xai/v1`    | `kie:grok-4-3`          |
| `kie:chat:<model>`                       | OpenAI Chat Completions (`POST /chat/completions`) | `https://api.kie.ai/v1`        | `kie:chat:my-model`     |

## Caching and billing

The `kie:` provider has no separate account identifier for caching. To keep replies private to each account, promptfoo sends each Chat Completions and Responses request to Kie AI, even with caching enabled. Kie AI may bill you for repeated requests.

With caching enabled, Messages can reuse replies in memory within a single provider instance. Two instances never share replies, even if they have the same label. Running the evaluation again can incur new charges.

## Basic Configuration

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
providers:
  - id: kie:gpt-5.4
    config:
      max_output_tokens: 512
  - id: kie:claude-sonnet-4-6
    config:
      max_tokens: 512

prompts:
  - 'Answer concisely: {{question}}'

tests:
  - vars:
      question: 'What is the capital of France?'
    assert:
      - type: icontains
        value: 'Paris'
```

## Discovering Live Model IDs

Model availability changes over time. Query the live `/models` endpoint for the surface you are evaluating with your `KIE_API_KEY`:

```sh
# OpenAI Responses models
curl -s -H "Authorization: Bearer $KIE_API_KEY" https://api.kie.ai/openai/v1/models

# Anthropic Messages models
curl -s -H "Authorization: Bearer $KIE_API_KEY" https://api.kie.ai/anthropic/v1/models

# xAI Responses models
curl -s -H "Authorization: Bearer $KIE_API_KEY" https://api.kie.ai/xai/v1/models
```

## Configuration Options

- `kie:responses:<model>` and `kie:xai:<model>` accept shared [OpenAI Responses options](/docs/providers/openai/) such as `max_output_tokens`, `reasoning`, `temperature`, `tools`, and `response_format`.
- `kie:messages:<model>` accepts shared [Anthropic Messages options](/docs/providers/anthropic/) such as `max_tokens`, `temperature`, `thinking`, `effort`, and `tools`.
- `kie:chat:<model>` accepts shared [OpenAI Chat Completions options](/docs/providers/openai/) such as `max_tokens`, `temperature`, `top_p`, and `tools`.

### Custom Base URL or Environment Variable

To route requests through an internal proxy or read credentials from a custom environment variable, set `apiBaseUrl` and `apiKeyEnvar`:

```yaml title="promptfooconfig.yaml"
providers:
  - id: kie:messages:claude-sonnet-4-6
    config:
      apiBaseUrl: https://proxy.example.com/kie/anthropic
      apiKeyEnvar: MY_KIE_TOKEN
      max_tokens: 512
```

## Example

See the runnable example in [`examples/provider-kie`](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-kie).

## Additional Resources

- [Kie AI Documentation](https://docs.kie.ai/)
- [Kie AI API Keys](https://kie.ai/api-key)
