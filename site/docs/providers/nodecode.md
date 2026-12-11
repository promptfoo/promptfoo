---
title: Nodecode
sidebar_label: Nodecode
description: Configure Nodecode's Cyber v1 security model in promptfoo with the OpenAI-compatible provider, including reasoning effort, token limits, and a runnable example.
---

# Nodecode

Use promptfoo's [OpenAI provider](/docs/providers/openai/) with [Nodecode Cyber v1](https://nodecode.ai/docs/cyber).

:::warning

Cyber v1 is modified to refuse fewer security requests than its base model. Review outputs before using them in applications.

:::

Review [Nodecode’s privacy policy](https://nodecode.ai/privacy) before sending eval data.

## Setup

Create a key at [nodecode.ai/account/keys](https://nodecode.ai/account/keys) and set `NODECODE_API_KEY` in your shell, or load it from a file with `--env-file`.

```yaml
providers:
  - id: openai:chat:nodecode-cyber-v1
    config:
      apiBaseUrl: https://api.nodecode.ai/v1
      apiKeyEnvar: NODECODE_API_KEY
      headers:
        OpenAI-Organization: ''
      omitDefaults: true
      temperature: 0
      max_tokens: 300
      showThinking: false
      passthrough:
        reasoning_effort: low
```

`apiBaseUrl` overrides OpenAI endpoint environment variables. `apiKeyEnvar` selects only `NODECODE_API_KEY`; a missing key does not fall back to `OPENAI_API_KEY`. The empty `OpenAI-Organization` header overrides any inherited `OPENAI_ORGANIZATION` value.

## Configuration

- `max_tokens` covers reasoning and the answer. Increase it if the model returns empty content with `finish_reason: length`.
- Put `reasoning_effort` under `passthrough` to forward it to Nodecode.
- `showThinking: false` excludes reasoning text from assertions.

`GET https://api.nodecode.ai/v1/models` lists the available model IDs. Nodecode has no embeddings endpoint, so use another provider for [similarity assertions](/docs/configuration/expected-outputs/similar/).

## Example

The [provider-nodecode example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-nodecode) asks Cyber v1 two short security questions and checks the answers with built-in assertions.
