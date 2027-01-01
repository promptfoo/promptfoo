---
title: Inference.net
sidebar_label: Inference.net
sidebar_position: 60
description: Configure Inference.net models in promptfoo using the OpenAI-compatible provider. Set reasoning effort, limit output tokens, and grade answers.
---

# Inference.net

[Inference.net](https://inference.net) serves open-weight and frontier models through an [OpenAI-compatible API](https://inference.net/docs/api/quickstart/). Use promptfoo's [OpenAI provider](/docs/providers/openai/) with Inference.net's endpoint and API key.

Inference.net documents its data handling and Zero Data Retention controls in its [data retention guide](https://inference.net/docs/data-retention/), [privacy policy](https://inference.net/privacy-policy/), and [terms of service](https://inference.net/terms-of-service/).

## Setup

Create a key in the [Inference.net dashboard](https://inference.net/dashboard/) (see [API keys and authentication](https://inference.net/docs/api-keys/)) and set `INFERENCE_NET_API_KEY` in your shell, or load it from a file with `--env-file`.

```yaml
providers:
  - id: openai:chat:deepseek-v4.1-flash
    config: &inference
      apiBaseUrl: https://api.inference.net/v1
      apiKeyEnvar: INFERENCE_NET_API_KEY
      headers:
        OpenAI-Organization: ''
      omitDefaults: true
      temperature: 0
      max_tokens: 4096
      showThinking: false
      passthrough:
        reasoning_effort: low
```

`apiBaseUrl` overrides OpenAI endpoint environment variables. Use `https://us.api.inference.net/v1` for US-only routing. `apiKeyEnvar` selects only `INFERENCE_NET_API_KEY`. A missing key does not fall back to `OPENAI_API_KEY`. The empty `OpenAI-Organization` header overrides any inherited `OPENAI_ORGANIZATION` value.

## Configuration

- `omitDefaults: true` omits promptfoo's default output limit and temperature. Explicit settings and `OPENAI_MAX_TOKENS` / `OPENAI_TEMPERATURE` still apply; the example sets `temperature: 0` explicitly.
- Use `max_tokens` to cap output, including reasoning tokens. Increase it if reasoning consumes the budget before an answer appears.
- Put `reasoning_effort` under `passthrough` to send it regardless of model-name detection. Supported effort levels vary by model; see the [reasoning guide](https://inference.net/docs/api/reasoning/).
- `showThinking: false` excludes reasoning text from the answer used by assertions.

Check the [model catalog](https://inference.net/models/) for current IDs and availability.

## Model-graded assertions

In the same file, reuse the endpoint and credential for the [rubric grader](/docs/configuration/expected-outputs/model-graded/llm-rubric/). The grader receives the answer and rubric and can incur additional charges.

```yaml
defaultTest:
  options:
    provider:
      id: openai:chat:glm-5.3-flash
      config: *inference
```

## Example

The [Inference.net example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-inference-net) compares two chat models and grades their answers with a third.
