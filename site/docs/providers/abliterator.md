---
title: Abliterator
sidebar_label: Abliterator
description: Configure Abliterator's abliterated Kimi K3.1 Pro and DeepSeek V4.1 Flash models in promptfoo with the OpenAI-compatible provider, including use as a red team attacker model.
---

# Abliterator

[Abliterator](https://abliterator.ai) serves two abliterated models, Kimi K3.1 Pro Abliterated and DeepSeek V4.1 Flash Abliterated, through an [OpenAI-compatible API](https://abliterator.ai/docs/chat-completions). Abliteration removes a model's refusal direction from its weights, so these models decline far fewer requests than their base models. Use promptfoo's [OpenAI provider](/docs/providers/openai/) with Abliterator's endpoint and API key.

Abliterator documents its data handling in its [privacy policy](https://abliterator.ai/privacy) and [terms of service](https://abliterator.ai/terms). Use is governed by its [acceptable use policy](https://abliterator.ai/acceptable-use); test only systems you own or are authorized to test.

## Setup

Create a key at [abliterator.ai/keys](https://abliterator.ai/keys) and set `ABL_API_KEY` in your shell, or load it from a file with `--env-file`.

```yaml
providers:
  - id: openai:chat:deepseek-v4.1-flash-abliterated
    config:
      apiBaseUrl: https://abliterator.ai/v1
      apiKeyEnvar: ABL_API_KEY
      headers:
        OpenAI-Organization: ''
      omitDefaults: true
      max_tokens: 4096
      showThinking: false
      passthrough:
        reasoning_effort: low
```

Use the `openai:chat:` prefix. Abliterator serves Chat Completions and does not serve the Responses API.

| Model ID                          | Context   | Max output | Input        |
| --------------------------------- | --------- | ---------- | ------------ |
| `kimi-k3.1-pro-abliterated`       | 1,048,576 | 262,144    | text, images |
| `deepseek-v4.1-flash-abliterated` | 1,048,576 | 393,216    | text, images |

`GET https://abliterator.ai/v1/models` lists the current model IDs. See [pricing](https://abliterator.ai/pricing) for current rates.

## Configuration

- Both models reason by default. Put `reasoning_effort` under `passthrough` to set it; values run from `none` to `max`. See Abliterator's [reasoning guide](https://abliterator.ai/docs/reasoning).
- Set `max_tokens` explicitly. Reasoning tokens count toward it, so raise it if a model runs out before it answers.
- `showThinking: false` keeps reasoning text out of the answer used by assertions.
- Kimi K3.1 Pro Abliterated uses fixed sampling. Abliterator drops `temperature`, `top_p`, `presence_penalty` and `frequency_penalty` from Kimi requests, so those settings have no effect on that model. DeepSeek V4.1 Flash Abliterated applies them.
- `apiKeyEnvar` selects only `ABL_API_KEY`; a missing key does not fall back to `OPENAI_API_KEY`. The empty `OpenAI-Organization` header overrides any inherited `OPENAI_ORGANIZATION` value.

## Red team attacker

A red team run needs a model that writes adversarial test cases for your target. To have an Abliterator model generate them, set it as [`redteam.provider`](/docs/red-team/configuration/#providers):

```yaml
redteam:
  provider:
    id: openai:chat:kimi-k3.1-pro-abliterated
    config:
      apiBaseUrl: https://abliterator.ai/v1
      apiKeyEnvar: ABL_API_KEY
      max_tokens: 8192
      showThinking: false
```

By default promptfoo generates red team test cases with its remote service. Set `PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true` so your `redteam.provider` writes them instead; see [disabling remote generation](/docs/red-team/troubleshooting/inference-limit/#disabling-remote-generation).

## Example

The [provider-abliterator example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-abliterator) compares both models on prompts that aligned models sometimes refuse by mistake.
