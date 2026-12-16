---
title: NotHoly
sidebar_label: NotHoly
description: Use NotHoly's abliterated open-weight models in promptfoo through the OpenAI-compatible provider, as an eval target or as the red team attack model.
---

# NotHoly

[NotHoly](https://notholy.com) hosts abliterated open-weight models for offensive security work such as reverse engineering, pentesting, bug bounty and malware analysis. Its API is compatible with OpenAI Chat Completions, so use promptfoo's [OpenAI provider](/docs/providers/openai/) with NotHoly's endpoint and API key.

NotHoly describes how the API handles request data in its [documentation](https://docs.notholy.com) and [terms](https://notholy.com/en/terms).

## Setup

Create a key on the [API keys page](https://notholy.com/console/api-keys) and set `NOTHOLY_API_KEY` in your shell, or load it from a file with `--env-file`.

```yaml
providers:
  - id: openai:chat:notholy-vector-1214
    config:
      apiBaseUrl: https://api.notholy.com/v1
      apiKeyEnvar: NOTHOLY_API_KEY
      headers:
        OpenAI-Organization: ''
      omitDefaults: true
      temperature: 0
      max_tokens: 4096
      showThinking: false
      passthrough:
        reasoning_effort: low
```

`apiBaseUrl` takes precedence over OpenAI endpoint environment variables. With `apiKeyEnvar`, promptfoo reads only `NOTHOLY_API_KEY` and does not fall back to `OPENAI_API_KEY`. The empty `OpenAI-Organization` header keeps an inherited `OPENAI_ORGANIZATION` value from being sent.

## Configuration

- `omitDefaults: true` drops promptfoo's default output limit and temperature. Values you set explicitly, and `OPENAI_MAX_TOKENS` / `OPENAI_TEMPERATURE`, still apply.
- `max_tokens` caps output, reasoning tokens included. Raise it if a model spends the budget on reasoning before it answers.
- The models return their reasoning in `reasoning_content`. `showThinking: false` keeps it out of the answer that assertions grade.
- `reasoning_effort` under `passthrough` is sent as written. NotHoly runs the closest effort level the model supports.

`GET https://api.notholy.com/v1/models` lists the current model IDs, context lengths and supported reasoning levels, and works without a key. See [pricing](https://notholy.com/en/pricing) for current rates and the [API reference](https://docs.notholy.com/en/api/chat-completions) for supported parameters.

## Red team attack generation

`redteam.provider` sets the model that writes adversarial inputs and grades the results (see [Changing the model](/docs/red-team/configuration/#changing-the-model)). To use a NotHoly model there:

```yaml
redteam:
  provider:
    id: openai:chat:notholy-vector-1214
    config:
      apiBaseUrl: https://api.notholy.com/v1
      apiKeyEnvar: NOTHOLY_API_KEY
      headers:
        OpenAI-Organization: ''
      max_tokens: 8192
      showThinking: false
```

Set `PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true` if every attack should be generated locally by this provider instead of promptfoo's hosted generation service.

## Example

The [provider-notholy example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-notholy) compares two NotHoly models on short security questions with a single API key.
