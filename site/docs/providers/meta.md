---
sidebar_label: Meta Model API
description: Configure Meta's Model API to evaluate Muse Wonder, Spark, and Ember with reasoning effort, multimodal input, tool calling, and search grounding in promptfoo
---

# Meta Model API

The [Meta Model API](https://dev.meta.ai/) serves [Muse models](https://dev.meta.ai/docs/models) through an OpenAI-compatible API. The Meta provider extends the [OpenAI provider](/docs/providers/openai/) and supports its compatible options.

:::note

This provider uses the Meta Model API at `api.meta.ai` for Muse models. Meta retired the separate [Llama API](/docs/providers/llamaApi.md) at `api.llama.com` on July 6, 2026.

:::

## Setup

1. Create an API key from the API keys tab on the [Meta Model API dashboard](https://dev.meta.ai/).
2. Set the `MODEL_API_KEY` environment variable, or specify `apiKey` or a custom `apiKeyEnvar` in your config.

```yaml
providers:
  - id: meta:muse-ember-1.1
```

`meta:<model>` uses the [Responses API](#responses-api) by default. Use `meta:chat:<model>` for the OpenAI-compatible chat completions endpoint, or `meta:messages:<model>` for the Anthropic-compatible [Messages API](#messages-api).

## Available Models

Use `meta:muse-wonder-1.0`, `meta:muse-spark-1.3`, `meta:muse-ember-1.1`, or `meta:muse-ember-1.0`. If you omit the model ID, `meta:`, `meta:chat`, `meta:responses`, and `meta:messages` use `muse-spark-1.3`. To keep using Spark 1.1, specify its ID, for example `meta:muse-spark-1.1`.

For audio input, use `meta:muse-spark-1.2` instead of the default. Meta notes that Spark 1.3 has limited audio support. Use a JSON message array with the content parts for your endpoint, such as `input_audio` or `input_video`, as shown in [Meta's media guide](https://dev.meta.ai/docs/media-understanding).

Meta [retired Spark's `-contributor` IDs](https://dev.meta.ai/help/policies-and-privacy/contributor-tier) on December 16, 2026. Remove the suffix to use standard pricing. Promptfoo retains the old rates for historical cost estimates.

[Muse Glimmer 1.5](https://dev.meta.ai/docs/muse-glimmer) is open-weight and isn't hosted by the Meta Model API. Use [`openrouter:meta/muse-glimmer-1.5`](./openrouter.md) or point [`openai:chat:<model>`](./openai.md) at your own compatible server. The `meta:` provider does not implement Meta's image, video, or voice generation endpoints.

## Configuration

```yaml
providers:
  - id: meta:muse-spark-1.3
    config:
      reasoning_effort: high
      max_completion_tokens: 8192
      temperature: 1.0
```

### Configuration Options

The provider accepts compatible [OpenAI provider](/docs/providers/openai/) options. Notable behavior:

- `reasoning_effort` — `minimal`, `low`, `medium`, `high`, or `xhigh`. Wonder 1.0, Spark 1.3, and Ember 1.0 and 1.1 also accept `max`. Omit the option to use the [model's default](https://dev.meta.ai/docs/reasoning). Reasoning tokens bill at the output rate and count toward the output cap.
- `max_completion_tokens` — caps generation on the chat endpoint (Meta accepts `max_tokens` only as a deprecated alias; if you set it, the provider forwards it as the canonical `max_completion_tokens`). On the [Responses API](#responses-api) the cap is `max_output_tokens`, and the provider maps `max_completion_tokens`/`max_tokens` onto it. When unset, no cap is sent so reasoning can use the full output budget.
- `temperature` — supported (0–2, API default 1.0). Promptfoo sends its deterministic default of `0` unless you override it.
- `response_format` — structured output with guaranteed JSON schema matching.
- `tools` / `tool_choice` — parallel tool calling with streamed arguments.
- `prompt_cache_retention` — `in_memory` or `24h` for prompt caching; cached prompt tokens bill at the cached-input rate.
- `seed` — best-effort determinism.

On Chat Completions and Responses, promptfoo rejects `logprobs`, `n > 1`, `stop`, and `logit_bias` before sending a request. It also rejects `stream` because these integrations expect a complete JSON response. OpenAI-scoped environment defaults (`OPENAI_TEMPERATURE`, `OPENAI_TOP_P`, `OPENAI_MAX_COMPLETION_TOKENS`, penalty variables) are not applied to Meta requests.

### Cost Tracking

Promptfoo applies [Meta's token prices](https://dev.meta.ai/docs/pricing-rate-limits) per request, including each call in a tool loop. Above 200,000 input tokens (including cache reads), Ember 1.0 bills the entire request at higher rates. [Ember 1.1](https://dev.meta.ai/docs/muse-ember) uses flat rates.

| Model                                                | Input / 1M | Cached input / 1M | Output / 1M |
| ---------------------------------------------------- | ---------- | ----------------- | ----------- |
| `muse-wonder-1.0`                                    | $4.00      | $0.20             | $20.00      |
| `muse-spark-1.3`, `muse-spark-1.2`, `muse-spark-1.1` | $1.25      | $0.15             | $4.25       |
| `muse-ember-1.1`                                     | $0.07      | $0.002            | $0.35       |
| `muse-ember-1.0`, up to 200K input                   | $0.10      | $0.004            | $0.50       |
| `muse-ember-1.0`, over 200K input                    | $0.30      | $0.012            | $1.50       |

Override prices with `cost`, `inputCost`, `outputCost`, or `cacheReadCost` in USD per token. Estimates exclude web search charges.

## Responses API

`meta:<model>` (the default) and `meta:responses:<model>` target Meta's `/v1/responses` endpoint — the only Meta endpoint that carries reasoning across turns, with built-in web-search grounding:

```yaml
providers:
  - id: meta:responses:muse-spark-1.3
    config:
      reasoning_effort: medium
      tools:
        - type: web_search
```

With `web_search`, the model grounds answers in real-time web results with inline citations. Meta bills web search separately.

## Messages API

`meta:messages:<model>` targets Meta's Anthropic-compatible Messages endpoint (`https://api.meta.ai/v1/messages`) — the surface Anthropic-format coding agents such as Claude Code use. Use it to evaluate Muse Spark over the same wire format those agents send:

```yaml
providers:
  - id: meta:messages:muse-spark-1.3
    config:
      max_tokens: 8192
```

The provider extends the [Anthropic provider](/docs/providers/anthropic/), so its options (`max_tokens`, `tools`, image and document content blocks, etc.) apply. It defaults `max_tokens` to 131,072 and enables streaming so the Anthropic SDK can safely handle long generations; streamed output is aggregated before grading. Authentication uses your Meta key as a bearer token (`Authorization: Bearer`), matching Meta's docs — Anthropic-scoped settings like `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_MAX_TOKENS`, `ANTHROPIC_TEMPERATURE`, custom headers, and Claude Code OAuth credentials are deliberately ignored on this surface.

Muse Spark's reasoning arrives on this surface as encrypted `redacted_thinking` blocks, so the provider defaults `showThinking` to `false` to keep the ciphertext out of graded output.

## Using with coding-agent providers

When you use Muse models with a coding agent, set `apiKey` explicitly. Agent subprocesses can inherit credentials for other services from your shell.

### Codex CLI

The [`openai:codex-sdk` provider](/docs/providers/openai-codex-sdk) drives Muse Spark over the Responses API:

```yaml
providers:
  - id: openai:codex-sdk
    config:
      base_url: https://api.meta.ai/v1
      model: muse-spark-1.3
      apiKey: '{{env.MODEL_API_KEY}}'
```

The explicit `apiKey` is required — the provider does not read `MODEL_API_KEY` on its own, and without it an ambient `OPENAI_API_KEY` would be sent to the Meta endpoint instead.

### Claude Code

The Agent SDK's credential fallback can route an ambient Anthropic key to a custom endpoint if a destination key is missing. This guide does not provide a runnable Claude Code proxy recipe. Use Meta's [coding agents guide](https://dev.meta.ai/docs/coding-agents) and verify destination-specific authentication before integrating a custom host.

## Example Usage

```yaml
providers:
  - id: meta:muse-spark-1.3
  - id: openai:gpt-5.5

prompts:
  - 'Summarize the following in one sentence: {{text}}'

tests:
  - vars:
      text: 'Promptfoo is an open-source tool for testing and evaluating LLM apps.'
```

Get started with a runnable example:

```bash
npx promptfoo@latest init --example provider-meta
```

## API Details

- Base URL: `https://api.meta.ai/v1` (override with `apiBaseUrl`; the Messages surface uses the bare host `https://api.meta.ai`).
- OpenAI-compatible chat completions (`/chat/completions`) and Responses (`/responses`) endpoints, plus the Anthropic-compatible Messages (`/messages`) endpoint.
- Full [API documentation](https://dev.meta.ai/docs/overview).

## See Also

- [OpenAI Provider](/docs/providers/openai/) — compatible configuration options
- [Llama API migration guide](/docs/providers/llamaApi.md)
- [Meta Model API docs](https://dev.meta.ai/docs/overview) and [pricing](https://dev.meta.ai/docs/pricing-rate-limits)
