---
title: Oathbreaker
sidebar_label: Oathbreaker
sidebar_position: 60
description: Configure Oathbreaker's abliterated GLM, DeepSeek, Kimi, Qwen, and Hy models in Promptfoo with the OpenAI provider, reasoning effort, and output limits.
---

# Oathbreaker

[Oathbreaker](https://oathbreaker.ai) serves abliterated versions of open-weight models through an [OpenAI-compatible API](https://oathbreaker.ai/docs). Use Promptfoo's [OpenAI provider](/docs/providers/openai/) with Oathbreaker's endpoint and API key.

See Oathbreaker’s [privacy policy](https://oathbreaker.ai/privacy) and [terms of service](https://oathbreaker.ai/terms).

:::warning

Abliterated models have had their refusal behavior weakened. Review outputs before using them in an application, and follow the model licenses and Oathbreaker's terms.

:::

## Setup

Create an API key in the [Oathbreaker console](https://oathbreaker.ai). Set `OATHBREAKER_API_KEY` in your shell, or load it from a file with `--env-file`.

```yaml
providers:
  - id: openai:chat:oathbreaker-glm-5.3-flash
    config:
      apiBaseUrl: https://oathbreaker.ai/v1
      apiKeyEnvar: OATHBREAKER_API_KEY
      headers:
        OpenAI-Organization: ''
      temperature: 0
      max_tokens: 4096
      showThinking: false
      passthrough:
        reasoning_effort: low
```

`apiBaseUrl` overrides OpenAI endpoint environment variables; change it if you route requests through your own gateway. `apiKeyEnvar` selects only `OATHBREAKER_API_KEY`; a missing key does not fall back to `OPENAI_API_KEY`. The empty `OpenAI-Organization` header overrides any inherited `OPENAI_ORGANIZATION` value.

## Configuration

List model IDs, context windows, and output limits with `GET https://oathbreaker.ai/v1/models` (no key required). Check the [API reference](https://oathbreaker.ai/docs) for supported parameters.

- Models that list `image` under `architecture.input_modalities` accept images as inline base64 data URLs. Remote image URLs are refused.
- Set `passthrough.reasoning_effort` to control reasoning. `max_tokens` covers both reasoning and the answer.
- Set `showThinking: false` to keep reasoning text out of the output used by assertions.
- Unset `OPENAI_PRESENCE_PENALTY` and `OPENAI_FREQUENCY_PENALTY` if the API rejects these inherited options.
- Lower `--max-concurrency` if requests return HTTP 429.

## Red teaming

Only test systems you own or have written permission to test. To use the hosted model for [red team generation](/docs/red-team/configuration/#providers), copy the provider entry above, including its `config`, into `redteam.provider`. Start with `redteam.strategies: [basic]`.

[Disabling remote generation](/docs/red-team/troubleshooting/inference-limit/#disabling-remote-generation) with `PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true` still sends data to the configured model. Check grader overrides and generated case counts. Plugins that require Promptfoo's remote service may produce no cases.

## Example

The [provider-oathbreaker example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-oathbreaker) compares two Oathbreaker models with the same API key.
