---
sidebar_label: Moonshot (Kimi)
description: Configure Moonshot AI's OpenAI-compatible API to evaluate Kimi reasoning and vision models with promptfoo
---

# Moonshot (Kimi)

[Moonshot AI](https://platform.kimi.ai/) provides an OpenAI-compatible API for Kimi. Promptfoo sends [Chat Completions](/docs/providers/openai/) requests and handles Kimi’s sampling and token limits.

## Setup

1. Get an API key from the [Kimi (Moonshot) platform](https://platform.kimi.ai/console/api-keys).
2. Set the `MOONSHOT_API_KEY` environment variable or specify `apiKey` in your config.

The K3 series models require a successful account top-up of at least $1; see the [access requirements](https://platform.kimi.ai/docs/guide/kimi-k3-1-pro-quickstart#access-requirements).

```yaml
providers:
  - id: moonshot:kimi-k3.1-pro
```

Both `moonshot:<model>` and `moonshot:chat:<model>` resolve to the chat completions endpoint. If you omit the model, the provider defaults to `kimi-k3.1-pro`.

## Available Models

Check the [models available to your account](https://platform.kimi.ai/docs/api/list-models) before choosing a version. `kimi-k3.1-pro`, `kimi-k3.1-pro-highspeed` and `kimi-k3` support vision and always reason.

For saved K2 and Moonshot v1 configurations, check [Kimi's international catalog](https://platform.kimi.ai/docs/models) or the [China catalog](https://platform.kimi.com/docs/models). Access to legacy models depends on your region and account.

## Configuration

```yaml
providers:
  - id: moonshot:kimi-k3.1-pro
    config:
      reasoning_effort: low
      showThinking: false
```

### Configuration Options

Commonly forwarded Chat Completions options include:

- `temperature`, `max_tokens`, `top_p`, `presence_penalty`, `frequency_penalty`
- `response_format` (JSON mode), `tools` / `tool_choice` (function calling)
- `showThinking` — set to `false` to drop a thinking model's reasoning from the graded output (default `true`)
- To track costs, set `inputCost`, `outputCost`, and `cacheReadCost` in USD per token. Divide [Moonshot's per-million prices](https://platform.kimi.ai/docs/pricing/chat) by 1,000,000. The `cost` option supplies a flat fallback.

Only fields emitted by the OpenAI-compatible chat adapter and accepted by the selected Kimi model are sent; arbitrary OpenAI options are not guaranteed to work.

Promptfoo estimates cache costs using Moonshot's [default cache lifetime](https://platform.kimi.ai/docs/pricing/chat) of five minutes. It prices writes as regular input and reads at `cacheReadCost` (or the input rate if omitted). The estimate does not cover higher write rates for extended caching.

## Kimi thinking models

The `kimi-k3` and `kimi-k2.x` models are reasoning models and behave differently from the `moonshot-v1` family:

- **Fixed sampling parameters.** Kimi pins `temperature` (`1.0` with thinking on), `top_p`, `n`, and the penalties to fixed values and returns a `400` ("invalid temperature: only 1 is allowed for this model") for any other value. The provider therefore does **not** send promptfoo's default `temperature`/`max_tokens` for `kimi-*` models — leave them unset (recommended) or set `temperature: 1`. The old `moonshot-v1` endpoints are retired.
- **Reasoning output.** Kimi returns a separate `reasoning_content` stream that promptfoo surfaces with a `Thinking: …` prefix. Set `showThinking: false` when you assert on structured output (for example `is-json`) so the reasoning doesn't contaminate the parsed result.
- **Token budget.** Reasoning tokens count against the output budget. When you leave the token limit unset the provider lets Moonshot apply its server default (32k for K2.x, 131k for K3); if you set one, leave generous headroom for the answer. Moonshot's canonical field is `max_completion_tokens` (`max_tokens` is a deprecated alias) — the provider sends `max_completion_tokens` for `kimi-*` models whichever of the two you configure.
- **Controlling thinking.** The two generations use different, mutually exclusive controls:
  - The K3 series (`kimi-k3.1-pro`, `kimi-k3.1-pro-highspeed`, `kimi-k3`) is always thinking and accepts a top-level `reasoning_effort` field, which the provider forwards from `config.reasoning_effort`. Supported values are `low`, `high`, and `max` (the default). Moonshot documents the K2.x `thinking` parameter as unsupported on the K3 series, so don't send it there.
  - `kimi-k2.6` and `kimi-k2.5` support `thinking: { type: disabled }` (pass it via `config.passthrough`); `kimi-k2.7-code` is always thinking. The `thinking` parameter is K2.x-only.
  - Setting `config.reasoning_effort` on a non-K3 model is a configuration error and the provider fails fast with a clear message instead of sending it.

```yaml
providers:
  - id: moonshot:kimi-k3.1-pro
    config:
      showThinking: false
      reasoning_effort: max # optional: low, high, or max (default)
```

See the [Kimi K3.1 Pro quickstart](https://platform.kimi.ai/docs/guide/kimi-k3-1-pro-quickstart), the [model parameter reference](https://platform.kimi.ai/docs/api/models-overview), and [Thinking Models](https://platform.kimi.ai/docs/guide/use-thinking-models) for the full behavior matrix.

## Vision

K3 and K3.1 accept base64-encoded image input using the standard OpenAI `image_url` content format. Moonshot does not accept remote image URLs — embed images as `data:` URIs or reference files uploaded to the Kimi platform as `ms://<file-id>`. For video with `kimi-k3`, upload the file first and use its `ms://` reference. See [Use the Kimi Vision Model](https://platform.kimi.ai/docs/guide/use-kimi-vision-model).

## Example Usage

```yaml
providers:
  - id: moonshot:kimi-k3.1-pro
  - id: openai:gpt-6-luna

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
