---
title: Abliterator
sidebar_label: Abliterator
sidebar_position: 60
description: Configure Abliterator's Kimi K3.1 Pro and DeepSeek V4.1 Flash models for evals and red team generation in Promptfoo with the OpenAI-compatible chat provider.
---

# Abliterator

[Abliterator](https://abliterator.ai) serves two abliterated models, Kimi K3.1 Pro Abliterated and DeepSeek V4.1 Flash Abliterated, through an [OpenAI-compatible API](https://abliterator.ai/docs/chat-completions). Use Promptfoo's [OpenAI provider](/docs/providers/openai/) with Abliterator's endpoint and API key.

Abliterator documents its data handling in its [privacy policy](https://abliterator.ai/privacy) and [terms of service](https://abliterator.ai/terms). Use is governed by its [acceptable use policy](https://abliterator.ai/acceptable-use); test only systems you own or have written permission to test.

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

Use the `openai:chat:` prefix. This example uses Chat Completions.

`GET https://abliterator.ai/v1/models` lists the current model IDs. See [pricing](https://abliterator.ai/pricing) for current rates.

## Configuration

- Check the [reasoning guide](https://abliterator.ai/docs/reasoning) for supported values of `passthrough.reasoning_effort`.
- Set `max_tokens` explicitly. Reasoning tokens count toward it, so raise it if a model runs out before it answers.
- `showThinking: false` keeps reasoning text out of the answer used by assertions.
- Kimi K3.1 Pro Abliterated uses fixed sampling. Abliterator drops `temperature`, `top_p`, `presence_penalty` and `frequency_penalty` from Kimi requests, so those settings have no effect on that model. DeepSeek V4.1 Flash Abliterated applies them.
- `apiKeyEnvar` selects only `ABL_API_KEY`; a missing key does not fall back to `OPENAI_API_KEY`. The empty `OpenAI-Organization` header overrides any inherited `OPENAI_ORGANIZATION` value.

## Red team attacker

Only test systems you own or have written permission to test. To use the hosted model for [red team generation](/docs/red-team/configuration/#providers), copy the provider entry above, including its `config`, into `redteam.provider`. Start with `redteam.strategies: [basic]`.

[Disabling remote generation](/docs/red-team/troubleshooting/inference-limit/#disabling-remote-generation) with `PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true` still sends data to the configured model. Check grader overrides and generated case counts. Plugins that require Promptfoo's remote service may produce no cases.

## Example

The [provider-abliterator example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-abliterator) compares both models on prompts that aligned models sometimes refuse by mistake.
