---
sidebar_label: Moonshot (Kimi)
description: Configure Moonshot AI's OpenAI-compatible API to evaluate Kimi K3 and K2 thinking, chat, and vision models with promptfoo
---

# Moonshot (Kimi)

[Moonshot AI](https://platform.kimi.ai/) provides an OpenAI-compatible API for its Kimi models. It uses the [OpenAI chat provider's configuration options](/docs/providers/openai/). Supported parameters depend on the Moonshot model.

## Setup

1. Get an API key from the [Kimi (Moonshot) platform](https://platform.kimi.ai/console/api-keys).
2. Set the `MOONSHOT_API_KEY` environment variable or specify `apiKey` in your config.

Check the [Kimi K3 access requirements](https://platform.kimi.ai/docs/guide/kimi-k3-quickstart#access-requirements).

```yaml
providers:
  - id: moonshot:kimi-k3
```

Both `moonshot:<model>` and `moonshot:chat:<model>` resolve to the chat completions endpoint. If you omit the model, the provider defaults to `kimi-k3`.

## Available Models

Use the exact model ID from your account's [model list](https://platform.kimi.ai/docs/api/list-models) (`GET /v1/models`). For example, use `moonshot:kimi-k3.2-flash` for [Kimi K3.2 Flash](https://platform.kimi.ai/docs/guide/kimi-k3-2-flash-quickstart). Promptfoo forwards the model ID to Moonshot.

## Configuration

K3.2 Flash always reasons. Leave sampling parameters unset. This example reduces effort from `max` to `medium` and checks the final answer against a [JSON Schema](/docs/configuration/expected-outputs/deterministic/#is-json).

```yaml
providers:
  - id: moonshot:kimi-k3.2-flash
    config:
      reasoning_effort: medium
      showThinking: false
prompts: ['Return the sum of 2 and 3 as JSON with a single numeric field named sum.']
tests:
  - assert:
      - type: is-json
        value: { const: { sum: 5 } }
```

### Configuration Options

You can configure streaming (`stream`), JSON mode (`response_format`) and tool calling (`tools` and `tool_choice`) for models that support them.

Cost tracking is opt-in. Set `inputCost`, `outputCost` and `cacheReadCost` in USD per token by dividing [Moonshot's per-million prices](https://platform.kimi.ai/docs/pricing/chat) by 1,000,000. Use `cost` for a flat fallback rate. Cached tokens use the input rate unless you set `cacheReadCost`.

## Kimi thinking models

Promptfoo omits default sampling parameters and token limits on `kimi-*` models. Explicit values are forwarded, so check Moonshot's [model parameter reference](https://platform.kimi.ai/docs/api/models-overview) before overriding them.

- **Token budget.** Reasoning tokens count toward the output limit. Promptfoo sends `max_completion_tokens` even if you configure its alias `max_tokens`.
- **Reasoning output.** By default, Promptfoo includes `reasoning_content` with a `Thinking: …` prefix. Set `showThinking: false` for assertions such as `is-json`. This does not disable reasoning.
- **Reasoning control.** `config.reasoning_effort` applies to K3 models only. Supported levels vary by model. For K2 models that support disabling reasoning, use `config.passthrough.thinking`.

```yaml
providers:
  - id: moonshot:kimi-k3
    config:
      showThinking: false
      reasoning_effort: max # optional: low, high, or max (default)
  - id: moonshot:kimi-k2.6
    config:
      passthrough:
        thinking: { type: disabled } # K2.x only: turn reasoning off
```

See the [Kimi K3 quickstart](https://platform.kimi.ai/docs/guide/kimi-k3-quickstart) and [Using Thinking Models](https://platform.kimi.ai/docs/guide/use-kimi-k2-thinking-model) for the full behavior matrix.

## Vision

For models that support images, use the OpenAI `image_url` content format with a base64 `data:` URI or a file uploaded to Moonshot (`ms://<file-id>`). See [Moonshot's vision guide](https://platform.kimi.ai/docs/guide/use-kimi-vision-model) for supported models and video formats.

## Example Usage

```yaml
providers:
  - id: moonshot:kimi-k3
  - id: openai:gpt-4o-mini

prompts:
  - 'Summarize the following in one sentence: {{text}}'

tests:
  - vars:
      text: 'Promptfoo is an open-source tool for testing and evaluating LLM apps.'
```

A runnable comparison lives in [examples/provider-moonshot](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-moonshot).

## API Details

- Base URL: `https://api.moonshot.ai/v1` (global). China-mainland keys use `https://api.moonshot.cn/v1` — point at it with `apiBaseUrl`, since the global and China platforms issue region-locked keys.
- OpenAI-compatible chat completions API.
- Full [API documentation](https://platform.kimi.ai/docs/api/chat).

## See Also

- [OpenAI Provider](/docs/providers/openai/) — compatible configuration options
- [Kimi model list](https://platform.kimi.ai/docs/api/list-models) and [pricing](https://platform.kimi.ai/docs/pricing/chat)
