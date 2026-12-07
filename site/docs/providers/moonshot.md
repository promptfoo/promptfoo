---
sidebar_label: Moonshot (Kimi)
description: "Configure Moonshot AI's OpenAI-compatible Kimi chat API in Promptfoo, set request options, and inspect reasoning output and supported multimodal inputs."
---

# Moonshot (Kimi)

[Moonshot AI](https://platform.kimi.ai/) provides an OpenAI-compatible API for its Kimi models — current Kimi models. The Moonshot provider uses the [OpenAI Chat Completions adapter](/docs/providers/openai/); only options that adapter actually forwards are available.

## Setup

1. Get an API key from the [Kimi (Moonshot) platform](https://platform.kimi.ai/console/api-keys).
2. Set the `MOONSHOT_API_KEY` environment variable or specify `apiKey` in your config.

Kimi K3 requires a successful account top-up of at least $1; see the [access requirements](https://platform.kimi.ai/docs/guide/kimi-k3-quickstart#access-requirements).

```yaml
providers:
  - id: moonshot:kimi-k3
```

Both `moonshot:<model>` and `moonshot:chat:<model>` resolve to the chat completions endpoint. If you omit the model, the provider defaults to `kimi-k3`.

## Available Models

Moonshot's lineup rotates over time — call the [list models API](https://platform.kimi.ai/docs/api/list-models) (`GET https://api.moonshot.ai/v1/models`) for the live set. As of writing:

- **Kimi K3 — previous-generation thinking model, 1M context:** `kimi-k3` (released July 2026). Always-on reasoning, native image and video understanding, and a top-level `reasoning_effort` control (see below).
- **Kimi K2 — thinking models, 256k context:** `kimi-k2.6`, `kimi-k2.7-code`, `kimi-k2.7-code-highspeed`. These reason before answering and emit a separate reasoning stream (see below).
- **Retired:** the `moonshot-v1` family and `kimi-k2.5` shut down platform-wide on August 31, 2026. Do not use their old IDs for new requests. Check the live catalog for `kimi-k3.1-pro`.

The older `kimi-k2-0711-preview`, `kimi-k2-0905-preview`, `kimi-k2-turbo-preview`, `kimi-k2-thinking`, `kimi-k2-thinking-turbo`, and `kimi-latest` ids were discontinued in 2026 — Moonshot recommends migrating to `kimi-k3`.

## Configuration

```yaml
providers:
  - id: moonshot:kimi-k3 # Leave fixed sampling parameters unset
```

### Configuration Options

Commonly forwarded Chat Completions options include:

- `temperature`, `max_tokens`, `top_p`, `presence_penalty`, `frequency_penalty`
- `response_format` (JSON mode), `tools` / `tool_choice` (function calling)
- `showThinking` — set to `false` to drop a thinking model's reasoning from the graded output (default `true`)
- `cost`, `inputCost`, `outputCost`, `cacheReadCost` — Moonshot ships no built-in price table, so set these to track cost. Every override is in USD per token. Moonshot's [official pricing page](https://platform.kimi.ai/docs/pricing/chat) publishes rates in USD per 1 million tokens, so divide each published rate by `1,000,000` before configuring it. `inputCost`/`outputCost` take precedence over the flat `cost`; `cacheReadCost` prices cached prompt tokens.

For example, these illustrative per-million rates convert to per-token overrides. Check the official pricing page for the current rates for your model before using them.

```yaml
providers:
  - id: moonshot:kimi-k3
    config:
      inputCost: 0.000003 # $3.00 per 1M tokens divided by 1,000,000
      cacheReadCost: 0.0000003 # $0.30 per 1M tokens divided by 1,000,000
      outputCost: 0.000015 # $15.00 per 1M tokens divided by 1,000,000
  - id: moonshot:kimi-k2.6
    config:
      inputCost: 0.00000095 # $0.95 per 1M tokens divided by 1,000,000
      cacheReadCost: 0.00000016 # $0.16 per 1M tokens divided by 1,000,000
      outputCost: 0.000004 # $4.00 per 1M tokens divided by 1,000,000
```

Only fields emitted by the OpenAI-compatible chat adapter and accepted by the selected Kimi model are sent; arbitrary OpenAI options are not guaranteed to work.

## Kimi thinking models

The `kimi-k3` and `kimi-k2.x` models are reasoning models and behave differently from the `moonshot-v1` family:

- **Fixed sampling parameters.** Kimi pins `temperature` (`1.0` with thinking on), `top_p`, `n`, and the penalties to fixed values and returns a `400` ("invalid temperature: only 1 is allowed for this model") for any other value. The provider therefore does **not** send promptfoo's default `temperature`/`max_tokens` for `kimi-*` models — leave them unset (recommended) or set `temperature: 1`. The old `moonshot-v1` endpoints are retired.
- **Reasoning output.** Kimi returns a separate `reasoning_content` stream that promptfoo surfaces with a `Thinking: …` prefix. Set `showThinking: false` when you assert on structured output (for example `is-json`) so the reasoning doesn't contaminate the parsed result.
- **Token budget.** Reasoning tokens count against the output budget. When you leave the token limit unset the provider lets Moonshot apply its server default (32k for K2.x, 131k for K3); if you set one, leave generous headroom for the answer. Moonshot's canonical field is `max_completion_tokens` (`max_tokens` is a deprecated alias) — the provider sends `max_completion_tokens` for `kimi-*` models whichever of the two you configure.
- **Controlling thinking.** The two generations use different, mutually exclusive controls:
  - `kimi-k3` is always thinking and accepts a top-level `reasoning_effort` field, which the provider forwards from `config.reasoning_effort`. Supported values are `low`, `high`, and `max` (the default). Do **not** send the K2.x `thinking` parameter to K3 — the API rejects it.
  - `kimi-k2.6` supports `thinking: { type: disabled }` (pass it via `config.passthrough`); `kimi-k2.7-code` is always thinking. The `thinking` parameter is K2.x-only.
  - Setting `config.reasoning_effort` on a non-K3 model is a configuration error and the provider fails fast with a clear message instead of sending it.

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

The multimodal Kimi models (`kimi-k3`, `kimi-k2.6`, `kimi-k2.7-code`, `kimi-k2.7-code-highspeed`) accept base64-encoded image input using the standard OpenAI `image_url` content format. Moonshot does not accept remote image URLs — embed images as `data:` URIs or reference files uploaded to the Kimi platform as `ms://<file-id>`. Video input is supported by `kimi-k3`, `kimi-k2.6`, `kimi-k2.7-code`, and `kimi-k2.7-code-highspeed`, referenced the same way after uploading via the files API. See [Use the Kimi Vision Model](https://platform.kimi.ai/docs/guide/use-kimi-vision-model).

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
