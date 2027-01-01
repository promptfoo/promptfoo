---
title: NotHoly
sidebar_label: NotHoly
sidebar_position: 60
description: Evaluate NotHoly chat models on security questions in promptfoo. Configure the OpenAI-compatible endpoint, reasoning controls and red team generation settings.
---

# NotHoly

Use the [OpenAI provider](/docs/providers/openai/) to evaluate [NotHoly](https://docs.notholy.com/en/api/chat-completions) chat models on security questions.

NotHoly describes how the API handles request data in its [documentation](https://docs.notholy.com) and [terms](https://notholy.com/en/terms).

## Setup

Create a key on the [API keys page](https://notholy.com/console/api-keys) and set `NOTHOLY_API_KEY` in your shell, or load it from a file with `--env-file`.

```yaml
providers:
  - id: openai:chat:notholy-vector
    config:
      apiBaseUrl: https://api.notholy.com/v1
      apiKeyEnvar: NOTHOLY_API_KEY
      headers:
        OpenAI-Organization: ''
      temperature: 0
      max_tokens: 4096
      showThinking: false
      passthrough:
        reasoning_effort: low
```

`apiBaseUrl` takes precedence over OpenAI endpoint environment variables. With `apiKeyEnvar`, promptfoo reads only `NOTHOLY_API_KEY` and does not fall back to `OPENAI_API_KEY`. The empty `OpenAI-Organization` header keeps an inherited `OPENAI_ORGANIZATION` value from being sent.

## Configuration

- `max_tokens` caps output, reasoning tokens included. Raise it if a model spends the budget on reasoning before it answers.
- The models return their reasoning in `reasoning_content`. `showThinking: false` keeps it out of the answer that assertions grade.
- `reasoning_effort` under `passthrough` is sent as written. NotHoly runs the closest effort level the model supports.

`GET https://api.notholy.com/v1/models` lists model IDs and supported reasoning levels.

## Red team attack generation

To use NotHoly as the [red team provider](/docs/red-team/configuration/#changing-the-model) for an authorized assessment, configure `redteam.provider` separately from the target.

```yaml
redteam:
  strategies: [basic]
  provider:
    id: openai:chat:notholy-vector
    config:
      apiBaseUrl: https://api.notholy.com/v1
      apiKeyEnvar: NOTHOLY_API_KEY
      headers:
        OpenAI-Organization: ''
      max_tokens: 8192
      showThinking: false
```

Set `PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true` to disable Promptfoo's remote generation service. NotHoly still receives data as a hosted provider. Choose plugins that support local generation and use `strategies: [basic]` to avoid the default `jailbreak:composite` strategy, which requires remote generation. [Check generated counts and skipped cases](/docs/red-team/configuration/#how-attacks-are-generated).

## Example

The [provider-notholy example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-notholy) compares two NotHoly models on short security questions with a single API key.
