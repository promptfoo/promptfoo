---
title: Oathbreaker
sidebar_label: Oathbreaker
description: Configure Oathbreaker's abliterated GLM-5.3, DeepSeek V4.1 Flash, Kimi K3.1 Pro, and Qwen4 35B-A3B models in promptfoo using the OpenAI-compatible provider, with reasoning effort and output limits.
---

# Oathbreaker

[Oathbreaker](https://oathbreaker.ai) serves abliterated versions of open-weight models through an [OpenAI-compatible API](https://oathbreaker.ai/docs). Use promptfoo's [OpenAI provider](/docs/providers/openai/) with Oathbreaker's endpoint and API key.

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

List model IDs and context limits with `GET https://oathbreaker.ai/v1/models` (no key required). Check the [API reference](https://oathbreaker.ai/docs) for supported parameters and limits.

- Context windows are 1,048,576 tokens on the GLM-5.3 models and 524,288 (`context_length`) on DeepSeek V4.1 Flash, Kimi K3.1 Pro, and Qwen4 35B-A3B.
- All models except `oathbreaker-glm-5.3` accept inline base64 data-URL image input (PNG, JPEG, WebP, or GIF, up to 64 images and 4 MiB of base64 data per request; remote image URLs are refused). `oathbreaker-glm-5.3` is text-only.
- Set `passthrough.reasoning_effort` to control reasoning. `max_tokens` covers both reasoning and the answer.
- Set `showThinking: false` to keep reasoning text out of the output used by assertions.
- Unset `OPENAI_PRESENCE_PENALTY` and `OPENAI_FREQUENCY_PENALTY` if the API rejects these inherited options.
- Lower `--max-concurrency` if requests return HTTP 429.

## Red teaming

To generate [red team](/docs/red-team/) test cases with an Oathbreaker model instead of promptfoo's remote generation service, set it as the red team provider and set `PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true`. See [changing the model](/docs/red-team/configuration/#changing-the-model) for details.

```yaml
redteam:
  provider:
    id: openai:chat:oathbreaker-glm-5.3
    config:
      apiBaseUrl: https://oathbreaker.ai/v1
      apiKeyEnvar: OATHBREAKER_API_KEY
      headers:
        OpenAI-Organization: ''
      max_tokens: 8192
      showThinking: false
      passthrough:
        reasoning_effort: low
```

Only test applications you own or have written permission to test. Oathbreaker's terms limit security testing to such systems, and you remain responsible for complying with applicable law.

## Example

The [provider-oathbreaker example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-oathbreaker) compares two Oathbreaker models with the same API key.
