---
title: AI Stupid Level
sidebar_label: AI Stupid Level
description: Evaluate AI Stupid Level's benchmark-based routing modes in Promptfoo with the OpenAI-compatible provider, using your own provider keys and a single router key.
sidebar_position: 42
---

# AI Stupid Level

[AI Stupid Level](https://aistupidlevel.info) runs scheduled coding, reasoning and tool-use benchmarks. Its Smart Router is an [OpenAI-compatible API](https://aistupidlevel.info/router/docs) that selects a model based on the routing mode and the models available to your account. Use Promptfoo's [OpenAI provider](/docs/providers/openai/) with the router's endpoint and your router key.

The router calls providers (OpenAI, Anthropic, Google, DeepSeek, Moonshot, Zhipu) with the provider keys you add to your AI Stupid Level account, so each provider bills you directly. Prompt logging is off by default. See the [privacy policy](https://aistupidlevel.info/privacy) and [terms of service](https://aistupidlevel.info/terms).

## Setup

Create a router key at [aistupidlevel.info/router/keys](https://aistupidlevel.info/router/keys) and set `ASL_ROUTER_KEY` in your shell, or load it from a file with `--env-file`. For live calls, check your plan and add at least one provider key to your account.

```yaml
providers:
  - id: openai:chat:auto-coding
    config:
      apiBaseUrl: https://aistupidlevel.info/v1
      apiKeyEnvar: ASL_ROUTER_KEY
      headers:
        OpenAI-Organization: ''
      omitDefaults: true
      max_tokens: 4096
      showThinking: false
```

`apiKeyEnvar` selects only `ASL_ROUTER_KEY`; a missing key does not fall back to `OPENAI_API_KEY`. The empty `OpenAI-Organization` header overrides any inherited `OPENAI_ORGANIZATION` value.

## Model IDs

The model ID is a routing mode, or a real model ID to pin one model:

| Model ID                                        | Routes to                                                            |
| ----------------------------------------------- | -------------------------------------------------------------------- |
| `auto-coding`, `auto-reasoning`, `auto-tooling` | The model with the top score on that benchmark                       |
| `auto-best`                                     | The highest combined score                                           |
| `auto-value`, `auto-value-coding`               | The most benchmark points per measured dollar, among near-top models |
| `auto-fastest-quality`                          | A fast option within 5 points of the best available score            |
| `claude-opus-5-5`, `gpt-6-sol`, ...             | That model, without routing                                          |

`GET https://aistupidlevel.info/v1/models` lists every routing mode and model ID. The response's `model` field is the model that answered.

## Configuration

- `omitDefaults: true` omits Promptfoo's default output limit and temperature. Explicit settings and environment overrides still apply.
- `max_tokens` sets the output limit for these routing modes. When pinning an OpenAI reasoning model, use `max_completion_tokens` to include reasoning tokens in the limit.
- `showThinking: false` keeps reasoning text out of the answer used by assertions.
- Tool calling (`tools`, `tool_choice`) and `response_format` work as with OpenAI. The [routing policy](https://aistupidlevel.info/router/docs) and model availability determine whether calls in a tool loop use the same model.

## Testing without spending

Add `X-ASL-Sandbox: 'true'` to `headers` to check the configuration with a mock answer. See the [sandbox instructions](https://aistupidlevel.info/router/docs) for a public test key. No provider key is needed, and the request does not count against your plan.

## Example

The [provider-aistupidlevel example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-aistupidlevel) compares three routing modes (`auto-coding`, `auto-value-coding` and `auto-fastest-quality`) on the same prompts.
